#!/usr/bin/env node
/**
 * Fetch the pinned real-bundle corpus.
 *
 * The corpus is a set of published npm dist files. For every package we record
 * the exact registry metadata, the CDN URL that served the bytes, the fetch
 * time, the license, and the sha256 of the retained file. Downloaded bytes are
 * never executed by this script; they are parsed only to reject non-JavaScript
 * payloads. Execution, if any, happens exclusively inside the quickjs-wasi
 * closed runtime used by `restoreProgram`.
 *
 * Usage:
 *   node scripts/fetch-real-corpus.mjs [--force] [--only <name>] [--concurrency 4]
 */

import crypto from "node:crypto";
import { realpathSync } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { parse } from "@babel/parser";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const CORPUS_DIR = path.join(ROOT, "corpus/real");
const BUNDLE_DIR = path.join(CORPUS_DIR, "bundles");
const PACKAGES_PATH = path.join(CORPUS_DIR, "packages.json");
const MANIFEST_PATH = path.join(CORPUS_DIR, "manifest.json");
const MAX_BYTES = 400 * 1024;
const MIN_BYTES = 512;
const MAX_METADATA_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;
const USER_AGENT = "cj-corpus-fetcher/1 (+https://github.com/CalderKnox/cj)";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const REGISTRY_HOSTS = new Set(["registry.npmjs.org"]);
const JSDELIVR_API_HOSTS = new Set(["data.jsdelivr.com"]);
const CDN_HOSTS = new Set(["cdn.jsdelivr.net"]);
const PERMISSIVE = new Set([
  "0BSD",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC0-1.0",
  "ISC",
  "MIT",
  "Unlicense",
]);
function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function containsControl(value) {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Validate a pinned npm package name.
 *
 * @param {unknown} name - Candidate package name.
 * @returns {string | null} The name when valid, otherwise null.
 */
export function validatePackageName(name) {
  if (typeof name !== "string" || name.length === 0 || name.length > 214) {
    return null;
  }

  if (
    containsControl(name) ||
    name.includes("\\") ||
    name.includes("?") ||
    name.includes("#") ||
    name.includes("%")
  ) {
    return null;
  }
  const scoped = name.startsWith("@");
  const segments = scoped ? name.slice(1).split("/") : [name];
  if (segments.length !== (scoped ? 2 : 1)) {
    return null;
  }
  for (const segment of segments) {
    if (segment.length === 0 || !/^[a-z0-9][a-z0-9._~-]*$/.test(segment)) {
      return null;
    }
    if (segment.includes("..")) {
      return null;
    }
  }

  return name;
}

/**
 * Validate a pinned semver version.
 *
 * @param {unknown} version - Candidate version string.
 * @returns {string | null} The version when valid, otherwise null.
 */
export function validateVersion(version) {
  if (
    typeof version !== "string" ||
    version.length === 0 ||
    version.length > 256
  ) {
    return null;
  }
  if (
    containsControl(version) ||
    version.includes("/") ||
    version.includes("\\") ||
    version.includes("..")
  ) {
    return null;
  }
  const plusIndex = version.indexOf("+");
  let coreAndPrerelease = version;
  let build;
  if (plusIndex !== -1) {
    if (version.indexOf("+", plusIndex + 1) !== -1) {
      return null;
    }
    coreAndPrerelease = version.slice(0, plusIndex);
    build = version.slice(plusIndex + 1);

    if (!validVersionIdentifiers(build)) {
      return null;
    }
  }
  let core = coreAndPrerelease;
  const dashIndex = coreAndPrerelease.indexOf("-");
  if (dashIndex !== -1) {
    core = coreAndPrerelease.slice(0, dashIndex);
    if (!validVersionIdentifiers(coreAndPrerelease.slice(dashIndex + 1))) {
      return null;
    }
  }
  const semverCore = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

  return semverCore.test(core) ? version : null;
}

function validVersionIdentifiers(value) {
  if (value.length === 0) {
    return false;
  }
  for (const part of value.split(".")) {
    if (!/^[0-9A-Za-z-]+$/.test(part)) {
      return false;
    }
  }
  return true;
}

/**
 * Normalize and validate a package-relative bundle path.
 *
 * @param {unknown} candidate - Candidate path from package metadata or manifest.
 * @returns {string | null} A safe relative POSIX path, or null when rejected.
 */
export function normalizeBundlePath(candidate) {
  if (
    typeof candidate !== "string" ||
    candidate.length === 0 ||
    candidate.length > 1024
  ) {
    return null;
  }
  let value = candidate;
  while (value.startsWith("./")) {
    value = value.slice(2);
  }

  if (
    !value ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes("?") ||
    value.includes("#") ||
    value.includes("%") ||
    containsControl(value)
  ) {
    return null;
  }
  const segments = value.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      return null;
    }
  }
  return segments.join("/");
}

function entryId(name, version) {
  return `${name.replaceAll("/", "__")}@${version}`;
}

function safeSpecId(value) {
  const name =
    isRecord(value) && typeof value.name === "string" ? value.name : "";
  const version =
    isRecord(value) && typeof value.version === "string" ? value.version : "";
  return `${name.replaceAll("/", "__").slice(0, 300)}@${version.slice(0, 200)}`;
}

function validateSpec(value) {
  if (!isRecord(value)) {
    return null;
  }

  const name = validatePackageName(value.name);
  const version = validateVersion(value.version);
  if (!name || !version) {
    return null;
  }
  if (
    value.file !== undefined &&
    value.file !== null &&
    typeof value.file !== "string"
  ) {
    return null;
  }
  if (
    value.notes !== undefined &&
    value.notes !== null &&
    typeof value.notes !== "string"
  ) {
    return null;
  }
  return { ...value, name, version };
}

/**
 * Validate a manifest entry's package identity, file path and digest shape.
 *
 * @param {unknown} entry - Candidate manifest entry.
 * @returns {Record<string, unknown>} The validated entry.
 */
export function validateManifestEntry(entry) {
  if (!isRecord(entry)) {
    throw new Error("manifest entry must be an object");
  }

  const name = validatePackageName(entry.package);
  const version = validateVersion(entry.version);
  if (!name || !version) {
    throw new Error("manifest entry has an invalid package or version");
  }
  const expectedId = entryId(name, version);
  if (entry.id !== expectedId) {
    throw new Error(`manifest entry id mismatch: ${String(entry.id)}`);
  }
  const expectedFile = `bundles/${expectedId}.js`;

  if (entry.file !== expectedFile) {
    throw new Error(`manifest entry ${expectedId} has an unsafe file path`);
  }
  if (
    typeof entry.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(entry.sha256)
  ) {
    throw new Error(`manifest entry ${expectedId} has an invalid sha256`);
  }
  if (
    !Number.isSafeInteger(entry.bytes) ||
    entry.bytes < 0 ||
    entry.bytes > MAX_BYTES
  ) {
    throw new Error(`manifest entry ${expectedId} has an invalid byte count`);
  }
  return entry;
}

/**
 * Validate the top-level manifest and its entries before trusting local files.
 *
 * @param {unknown} raw - Parsed manifest JSON.
 * @returns {Record<string, unknown>} The validated manifest.
 */
export function validateManifest(raw) {
  if (!isRecord(raw)) {
    throw new Error("manifest must be an object");
  }
  if (raw.schemaVersion !== 1) {
    throw new Error("manifest schemaVersion must be 1");
  }

  if (!Array.isArray(raw.entries)) {
    throw new Error("manifest entries must be an array");
  }
  if (raw.failures !== undefined && !Array.isArray(raw.failures)) {
    throw new Error("manifest failures must be an array");
  }
  const seen = new Set();
  for (const entry of raw.entries) {
    const validated = validateManifestEntry(entry);
    if (seen.has(validated.id)) {
      throw new Error(`manifest contains duplicate id: ${validated.id}`);
    }

    seen.add(validated.id);
  }
  return raw;
}

function optionsForHosts(allowedHosts) {
  if (allowedHosts instanceof Set) {
    return allowedHosts;
  }
  return new Set(allowedHosts ?? []);
}

/**
 * Parse and validate an HTTPS URL against an explicit host allowlist.
 *
 * @param {unknown} value - Candidate absolute URL.
 * @param {Iterable<string>} allowedHosts - Allowed hostnames.
 * @returns {URL | null} The parsed URL, or null when rejected.
 */
export function parseAllowedHttpsUrl(value, allowedHosts) {
  const hosts = optionsForHosts(allowedHosts);
  let url;
  try {
    url = value instanceof URL ? new URL(value.href) : new URL(String(value));
  } catch {
    return null;
  }

  if (url.protocol !== "https:") {
    return null;
  }
  if (url.username !== "" || url.password !== "") {
    return null;
  }
  if (url.port !== "" && url.port !== "443") {
    return null;
  }
  if (!hosts.has(url.hostname)) {
    return null;
  }
  return url;
}

function requireAllowedHttpsUrl(value, allowedHosts) {
  const url = parseAllowedHttpsUrl(value, allowedHosts);

  if (!url) {
    throw new Error("disallowed-url");
  }
  return url;
}

/**
 * Resolve a redirect Location header against the current URL and policy.
 *
 * @param {unknown} location - Raw Location header value.
 * @param {URL | string} baseUrl - URL that produced the redirect.
 * @param {Iterable<string>} allowedHosts - Allowed hostnames.
 * @returns {URL | null} The validated redirect target, or null when rejected.
 */
export function resolveRedirectUrl(location, baseUrl, allowedHosts) {
  if (
    typeof location !== "string" ||
    location.length === 0 ||
    location.length > 4096 ||
    containsControl(location)
  ) {
    return null;
  }
  let resolved;
  try {
    resolved = new URL(location, baseUrl);
  } catch {
    return null;
  }
  return parseAllowedHttpsUrl(resolved, allowedHosts);
}

/**
 * Build and validate the jsDelivr CDN URL for a pinned bundle file.
 *
 * @param {unknown} name - Package name.
 * @param {unknown} version - Package version.
 * @param {unknown} relativePath - Safe package-relative file path.
 * @returns {string | null} The validated URL string, or null when rejected.
 */
export function cdnBundleUrl(name, version, relativePath) {
  const safeName = validatePackageName(name);
  const safeVersion = validateVersion(version);
  const safePath = normalizeBundlePath(relativePath);

  if (!safeName || !safeVersion || !safePath) {
    return null;
  }
  const encodedVersion = encodeURIComponent(safeVersion);
  const encodedPath = safePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const prefix = `/npm/${safeName}@${encodedVersion}/`;
  let url;
  try {
    url = new URL(`https://cdn.jsdelivr.net${prefix}${encodedPath}`);
  } catch {
    return null;
  }
  if (
    !parseAllowedHttpsUrl(url, CDN_HOSTS) ||
    !url.pathname.startsWith(prefix)
  ) {
    return null;
  }

  return url.href;
}

function registryUrl(name, version) {
  const encoded = name.startsWith("@")
    ? `@${encodeURIComponent(name.slice(1))}`
    : encodeURIComponent(name);
  return requireAllowedHttpsUrl(
    `https://registry.npmjs.org/${encoded}/${encodeURIComponent(version)}`,
    REGISTRY_HOSTS
  );
}

function listingUrl(name, version) {
  return requireAllowedHttpsUrl(
    `https://data.jsdelivr.com/v1/packages/npm/${name}@${encodeURIComponent(version)}`,
    JSDELIVR_API_HOSTS
  );
}

const MAX_CONCURRENCY = 8;
function optionArgument(argv, index, name) {
  const value = argv[index + 1];
  if (value === undefined || value.length === 0 || value.startsWith("--")) {
    throw new Error(`missing value for ${name}`);
  }
  return value;
}

/**
 * Parse corpus fetcher command-line options strictly.
 *
 * @param {readonly string[]} argv - Arguments after the script name.
 * @returns {{ force: boolean, only: string | null, concurrency: number }} Parsed options.
 */
export function parseCorpusOptions(argv) {
  const options = { force: false, only: null, concurrency: 4 };
  let sawOnly = false;
  let sawConcurrency = false;

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--force") {
      if (options.force) {
        throw new Error("duplicate --force option");
      }
      options.force = true;
      continue;
    }
    if (argument === "--only") {
      if (sawOnly) {
        throw new Error("duplicate --only option");
      }
      sawOnly = true;
      const value = optionArgument(argv, index, "--only");

      if (!validatePackageName(value)) {
        throw new Error(`invalid --only package: ${value}`);
      }
      options.only = value;
      index += 1;
      continue;
    }
    if (argument === "--concurrency") {
      if (sawConcurrency) {
        throw new Error("duplicate --concurrency option");
      }
      sawConcurrency = true;
      const raw = optionArgument(argv, index, "--concurrency");
      if (!/^\d+$/u.test(raw)) {
        throw new Error(`invalid --concurrency value: ${raw}`);
      }

      const value = Number(raw);
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error(`invalid --concurrency value: ${raw}`);
      }
      options.concurrency = Math.min(MAX_CONCURRENCY, value);
      index += 1;
      continue;
    }
    throw new Error(`unknown option: ${argument}`);
  }
  return options;
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

async function discardResponse(response) {
  if (response.body) {
    await response.body.cancel().catch(() => null);
  }
}

/**
 * Read a response body while enforcing a hard byte limit before and during
 * streaming.
 *
 * @param {Response} response - Fetch response.
 * @param {number} maxBytes - Maximum allowed body size.
 * @returns {Promise<Buffer>} The body bytes.
 */
export async function readResponseBytes(response, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error("invalid byte limit");
  }

  const header = response.headers?.get?.("content-length");
  let declared = null;
  if (typeof header === "string" && header.trim().length > 0) {
    const trimmed = header.trim();
    if (!/^\d+$/u.test(trimmed)) {
      throw new Error("invalid-content-length");
    }
    declared = Number(trimmed);
    if (!Number.isSafeInteger(declared)) {
      throw new Error("invalid-content-length");
    }

    if (declared > maxBytes) {
      await discardResponse(response);
      throw new Error(`too-large:${declared}`);
    }
  }
  if (!response.body) {
    if (response instanceof Response) {
      return Buffer.alloc(0);
    }
    if (typeof response.arrayBuffer !== "function") {
      throw new Error("invalid-response-body");
    }
    if (declared === null) {
      throw new Error("missing-content-length");
    }
    const bytes = Buffer.from(await response.arrayBuffer());

    if (bytes.length > maxBytes) {
      throw new Error(`too-large:${bytes.length}`);
    }
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      if (!(value instanceof Uint8Array)) {
        throw new Error("invalid-response-chunk");
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => null);
        throw new Error(`too-large:${total}`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader is already cancelled; no further cleanup is needed.
    }
  }
  return Buffer.concat(chunks, total);
}

async function readJsonResponse(response, maxBytes) {
  const bytes = await readResponseBytes(response, maxBytes);

  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error("invalid-json", { cause: error });
  }
}

async function fetchFollowingRedirects(initialUrl, allowedHosts) {
  let current = initialUrl;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await fetch(current, {
      headers: {
        "user-agent": USER_AGENT,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      if (!location) {
        await discardResponse(response);
        return {
          ok: false,
          status: response.status,
          url: current.href,
          error: "redirect-missing",
        };
      }
      if (redirects === MAX_REDIRECTS) {
        await discardResponse(response);
        return {
          ok: false,
          status: response.status,
          url: current.href,
          error: "too-many-redirects",
        };
      }

      const next = resolveRedirectUrl(location, current, allowedHosts);
      await discardResponse(response);
      if (!next) {
        return {
          ok: false,
          status: response.status,
          url: current.href,
          error: "redirect-rejected",
        };
      }
      current = next;
      continue;
    }
    if (response.status === 404) {
      await discardResponse(response);
      return {
        ok: false,
        status: 404,
        url: current.href,
        error: "not-found",
      };
    }

    if (response.ok) {
      return { ok: true, response, url: current.href };
    }
    await discardResponse(response);
    return {
      ok: false,
      status: response.status,
      url: current.href,
      error: `http-${response.status}`,
    };
  }
  return {
    ok: false,
    status: 0,
    url: current.href,
    error: "too-many-redirects",
  };
}

async function fetchWithRetry(rawUrl, allowedHosts, attempts = 3) {
  let initial;
  try {
    initial = requireAllowedHttpsUrl(rawUrl, allowedHosts);
  } catch {
    return {
      ok: false,
      status: 0,
      url: String(rawUrl),
      error: "disallowed-url",
    };
  }
  let lastError = "fetch-failed";

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const result = await fetchFollowingRedirects(initial, allowedHosts);
      if (result.ok || result.status === 404) {
        return result;
      }
      lastError = result.error;
      if (
        result.error === "redirect-missing" ||
        result.error === "redirect-rejected" ||
        result.error === "too-many-redirects"
      ) {
        return result;
      }
    } catch (error) {
      lastError = errorMessage(error);
    }
    await delay(250 * attempt);
  }

  return {
    ok: false,
    status: 0,
    url: initial.href,
    error: lastError ?? "fetch-failed",
  };
}

async function registryMetadata(name, version) {
  let url;
  try {
    url = registryUrl(name, version);
  } catch (error) {
    return { ok: false, error: `registry:${errorMessage(error)}` };
  }
  const result = await fetchWithRetry(url.href, REGISTRY_HOSTS);
  if (!result.ok) {
    return { ok: false, error: `registry:${result.error}` };
  }
  let metadata;

  try {
    metadata = await readJsonResponse(result.response, MAX_METADATA_BYTES);
  } catch (error) {
    return { ok: false, error: `registry:${errorMessage(error)}` };
  }
  if (!isRecord(metadata)) {
    return { ok: false, error: "registry:invalid-metadata" };
  }
  if (typeof metadata.name === "string" && metadata.name !== name) {
    return { ok: false, error: "registry:name-mismatch" };
  }
  if (typeof metadata.version === "string" && metadata.version !== version) {
    return { ok: false, error: "registry:version-mismatch" };
  }
  return { ok: true, metadata, url: url.href };
}

function licenseOf(metadata) {
  const raw = metadata.license;

  if (typeof raw === "string") {
    return raw;
  }
  if (raw && typeof raw === "object" && typeof raw.type === "string") {
    return raw.type;
  }
  if (Array.isArray(metadata.licenses)) {
    const first = metadata.licenses[0];
    if (first && typeof first.type === "string") {
      return first.type;
    }
  }
  return null;
}

/**
 * Pick the first permissive option from an SPDX expression such as
 * `MIT OR WTFPL` or `(MIT OR GPL-3.0-or-later)`. The retained bytes are then
 * used under that selected license, which the manifest records explicitly.
 */
function selectPermissive(expression) {
  if (!expression) {
    return null;
  }

  const options = expression
    .replaceAll("(", "")
    .replaceAll(")", "")
    .split(" OR ")
    .map((option) => option.trim());
  return options.find((option) => PERMISSIVE.has(option)) ?? null;
}

function flattenTree(entries, prefix = "") {
  const files = [];
  if (!Array.isArray(entries)) {
    return files;
  }
  for (const entry of entries) {
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      entry.name.length === 0
    ) {
      continue;
    }
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;

    if (entry.type === "directory") {
      files.push(...flattenTree(entry.files, name));
    } else {
      files.push(name);
    }
  }
  return files;
}

/**
 * Resolve the bundle path from package metadata, then fall back to the jsdelivr
 * file listing so packages without `main`/`unpkg` still produce a candidate.
 */
async function resolvePath(metadata, name, version) {
  const direct = [
    ["unpkg", metadata.unpkg],
    ["jsdelivr", metadata.jsdelivr],
    ["browser", typeof metadata.browser === "string" ? metadata.browser : null],
    ["main", metadata.main],
  ];
  for (const [via, candidate] of direct) {
    if (typeof candidate !== "string" || !candidate.endsWith(".js")) {
      continue;
    }
    const normalized = normalizeBundlePath(candidate);
    if (!normalized) {
      return { error: `unsafe-path:${via}` };
    }

    return { path: normalized, via };
  }
  let listing;
  try {
    listing = await fetchWithRetry(
      listingUrl(name, version),
      JSDELIVR_API_HOSTS
    );
  } catch {
    return null;
  }
  if (!listing.ok) {
    return null;
  }
  let tree;

  try {
    tree = await readJsonResponse(listing.response, MAX_METADATA_BYTES);
  } catch {
    return { error: "listing:invalid-response" };
  }
  if (!isRecord(tree) || !Array.isArray(tree.files)) {
    return null;
  }
  const files = [];
  for (const file of flattenTree(tree.files).filter((entry) =>
    entry.endsWith(".js")
  )) {
    const normalized = normalizeBundlePath(file);
    if (!normalized) {
      return { error: "unsafe-path:jsdelivr-listing" };
    }

    files.push(normalized);
  }
  const ranked = files
    .map((file) => ({
      file,
      score:
        (file.endsWith(".min.js") ? 0 : file.endsWith(".js") ? 1 : 9) +
        (file.includes("dist/") || file.includes("build/") ? 0 : 2) +
        file.split("/").length * 0.01,
    }))
    .sort((left, right) => left.score - right.score);
  return ranked[0] ? { path: ranked[0].file, via: "jsdelivr-listing" } : null;
}

function parseOkay(source) {
  try {
    parse(source, {
      sourceType: "unambiguous",
      allowReturnOutsideFunction: true,
      errorRecovery: false,
    });
    return true;
  } catch {
    return false;
  }
}

async function fetchEntry(input) {
  const spec = validateSpec(input);
  if (!spec) {
    return { ok: false, id: safeSpecId(input), error: "invalid-spec" };
  }

  const { name, version } = spec;
  const id = entryId(name, version);
  let explicitPath = null;
  if (spec.file !== undefined && spec.file !== null) {
    explicitPath = normalizeBundlePath(spec.file);
    if (!explicitPath) {
      return { ok: false, id, error: "unsafe-path" };
    }
  }
  const registry = await registryMetadata(name, version);
  if (!registry.ok) {
    return { ok: false, id, error: registry.error };
  }

  const licenseExpression = licenseOf(registry.metadata);
  const license = selectPermissive(licenseExpression);
  if (!license) {
    return {
      ok: false,
      id,
      error: `license-not-admitted:${licenseExpression ?? "unknown"}`,
    };
  }
  const resolved =
    explicitPath === null
      ? await resolvePath(registry.metadata, name, version)
      : { path: explicitPath, via: "explicit" };
  if (!resolved) {
    return { ok: false, id, error: "no-js-entry" };
  }
  if (resolved.error) {
    return { ok: false, id, error: resolved.error };
  }

  const url = cdnBundleUrl(name, version, resolved.path);
  if (!url) {
    return { ok: false, id, error: "unsafe-path" };
  }
  const download = await fetchWithRetry(url, CDN_HOSTS);
  if (!download.ok) {
    return { ok: false, id, error: `download:${download.error}` };
  }
  let bytes;

  try {
    bytes = await readResponseBytes(download.response, MAX_BYTES);
  } catch (error) {
    await discardResponse(download.response);
    return { ok: false, id, error: errorMessage(error) };
  }
  if (bytes.length < MIN_BYTES) {
    return { ok: false, id, error: `too-small:${bytes.length}` };
  }
  if (bytes.length > MAX_BYTES) {
    return { ok: false, id, error: `too-large:${bytes.length}` };
  }
  const source = bytes.toString("utf8");
  if (!parseOkay(source)) {
    return { ok: false, id, error: "unparseable" };
  }

  return {
    ok: true,
    id,
    entry: {
      id,
      package: name,
      version,
      license,
      licenseExpression,
      licenseSource: registry.url,
      resolvedPath: resolved.path,
      resolvedVia: resolved.via,
      source: {
        kind: "npm-dist",
        url,
        registryUrl: registry.url,
        fetchedAt: new Date().toISOString(),
      },
      file: `bundles/${id}.js`,
      sha256: sha256(bytes),
      bytes: bytes.length,
      notes: spec.notes ?? null,
    },
    bytes,
  };
}

async function runPool(items, concurrency, worker) {
  const results = [];
  let cursor = 0;
  async function drain() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  }
  const workers = [];
  for (let index = 0; index < Math.min(concurrency, items.length); index++) {
    workers.push(drain());
  }
  await Promise.all(workers);

  return results;
}

/**
 * Re-read registry metadata for an existing entry so license normalization
 * (for example `MIT OR WTFPL` → selected `MIT`) is refreshed without
 * re-downloading the bytes.
 */
async function refreshLicense(known, spec) {
  try {
    const registry = await registryMetadata(spec.name, spec.version);
    if (!registry.ok) {
      return known;
    }
    const licenseExpression = licenseOf(registry.metadata);
    const license = selectPermissive(licenseExpression);
    return license ? { ...known, license, licenseExpression } : known;
  } catch {
    return known;
  }
}

function isPathInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return (
    relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  );
}

async function reuseKnownFile(known) {
  const validated = validateManifestEntry(known);
  const filePath = path.join(CORPUS_DIR, validated.file);

  if (!isPathInside(BUNDLE_DIR, filePath)) {
    return null;
  }
  let info;
  try {
    info = await lstat(filePath);
  } catch {
    return null;
  }
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.size < MIN_BYTES ||
    info.size > MAX_BYTES ||
    info.size !== validated.bytes
  ) {
    return null;
  }
  const bytes = await readFile(filePath);

  if (
    bytes.length < MIN_BYTES ||
    bytes.length > MAX_BYTES ||
    sha256(bytes) !== validated.sha256
  ) {
    return null;
  }
  return { entry: validated, bytes };
}

async function existingFileMode(filePath) {
  try {
    const info = await stat(filePath);
    return info.mode & 0o777;
  } catch {
    return null;
  }
}

async function fsyncParentDirectory(directory) {
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Write a corpus artifact atomically with a bounded temporary name.
 *
 * @param {string} filePath - Destination path.
 * @param {string | Uint8Array} data - File contents.
 * @returns {Promise<void>} Resolves after the parent directory is synced.
 */
export async function writeFileAtomic(filePath, data) {
  const directory = path.dirname(filePath);
  const base = path.basename(filePath);
  const stem = `${base.slice(0, 16)}-${crypto.createHash("sha256").update(base).digest("hex").slice(0, 12)}`;
  const tempPath = path.join(
    directory,
    `.${stem}.${process.pid}.${crypto.randomUUID()}.tmp`
  );
  const mode = await existingFileMode(filePath);
  let handle;
  try {
    handle = await open(tempPath, "wx", mode ?? 0o666);

    if (mode !== null) {
      await handle.chmod(mode);
    }
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tempPath, filePath);
    await fsyncParentDirectory(directory);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => null);
    }
    await rm(tempPath, { force: true }).catch(() => null);
    throw error;
  }
}

async function readPreviousManifest() {
  let raw;
  try {
    raw = await readFile(MANIFEST_PATH, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return { entries: [], failures: [] };
    }
    throw error;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error("manifest.json is not valid JSON", { cause: error });
  }
  return validateManifest(parsed);
}

function failureMatchesPackage(failure, name) {
  if (!isRecord(failure) || typeof failure.id !== "string") {
    return false;
  }
  const normalized = name.replaceAll("/", "__");
  return failure.id === normalized || failure.id.startsWith(`${normalized}@`);
}

async function main() {
  const { force, only, concurrency } = parseCorpusOptions(
    process.argv.slice(2)
  );
  const specification = JSON.parse(await readFile(PACKAGES_PATH, "utf8"));

  if (!isRecord(specification) || !Array.isArray(specification.packages)) {
    throw new Error("packages.json must contain a packages array");
  }
  let specs = specification.packages;
  if (only) {
    specs = specs.filter((entry) => isRecord(entry) && entry.name === only);
    if (specs.length === 0) {
      throw new Error(`unknown --only package: ${only}`);
    }
  }
  await mkdir(BUNDLE_DIR, { recursive: true });

  const previous = await readPreviousManifest();
  const previousById = new Map(
    previous.entries.map((entry) => [entry.id, entry])
  );
  const results = await runPool(specs, concurrency, async (entry) => {
    const spec = validateSpec(entry);
    if (!spec) {
      return { ok: false, id: safeSpecId(entry), error: "invalid-spec" };
    }
    const id = entryId(spec.name, spec.version);
    try {
      const known = previousById.get(id);
      if (!force && known) {
        const reused = await reuseKnownFile(known);

        if (reused) {
          const refreshed = await refreshLicense(reused.entry, spec);
          return {
            ok: true,
            skipped: true,
            entry: refreshed,
            bytes: reused.bytes,
          };
        }
      }
      return await fetchEntry(spec);
    } catch (error) {
      return { ok: false, id, error: errorMessage(error) };
    }
  });
  const entries = [];
  const failures = [];
  for (const result of results) {
    if (result.ok) {
      const entry = validateManifestEntry(result.entry);
      const filePath = path.join(CORPUS_DIR, entry.file);

      if (!isPathInside(BUNDLE_DIR, filePath)) {
        throw new Error(`unsafe corpus file path: ${entry.file}`);
      }
      if (!result.skipped) {
        await writeFileAtomic(filePath, result.bytes);
      }
      const info = await lstat(filePath);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        info.size !== entry.bytes
      ) {
        throw new Error(`corpus file integrity check failed: ${entry.file}`);
      }
      const stored = await readFile(filePath);

      if (stored.length !== entry.bytes || sha256(stored) !== entry.sha256) {
        throw new Error(`corpus file digest mismatch: ${entry.file}`);
      }
      entries.push(entry);
    } else {
      failures.push({ id: result.id, error: result.error });
    }
  }
  if (only) {
    for (const entry of previous.entries) {
      if (entry.package !== only) {
        entries.push(entry);
      }
    }
    for (const failure of previous.failures ?? []) {
      if (!failureMatchesPackage(failure, only)) {
        failures.push(failure);
      }
    }
  }
  entries.sort((left, right) => left.id.localeCompare(right.id));
  failures.sort((left, right) =>
    String(left.id ?? "").localeCompare(String(right.id ?? ""))
  );
  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    maxBytes: MAX_BYTES,
    minBytes: MIN_BYTES,
    entries,
    failures,
  };

  validateManifest(manifest);
  await writeFileAtomic(
    MANIFEST_PATH,
    `${JSON.stringify(manifest, null, 2)}\n`
  );
  const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  process.stdout.write(
    `corpus: ${entries.length} bundles, ${failures.length} failures, ${(totalBytes / 1024 / 1024).toFixed(2)} MiB\n`
  );
  for (const failure of failures) {
    process.stdout.write(`  skip ${failure.id}: ${failure.error}\n`);
  }
}

function isInvokedDirectly() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return (
      realpathSync(path.resolve(process.argv[1])) ===
      realpathSync(import.meta.filename)
    );
  } catch {
    return false;
  }
}

if (isInvokedDirectly()) {
  main().catch((error) => {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 1;
  });
}
