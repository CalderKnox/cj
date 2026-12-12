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
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";

import { parse } from "@babel/parser";

const ROOT = path.resolve(new URL("..", import.meta.url).pathname);
const CORPUS_DIR = path.join(ROOT, "corpus/real");
const BUNDLE_DIR = path.join(CORPUS_DIR, "bundles");
const PACKAGES_PATH = path.join(CORPUS_DIR, "packages.json");
const MANIFEST_PATH = path.join(CORPUS_DIR, "manifest.json");

const MAX_BYTES = 400 * 1024;
const MIN_BYTES = 512;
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

function optionValue(argv, name, fallback) {
  const index = argv.indexOf(name);

  return index === -1 ? fallback : (argv[index + 1] ?? fallback);
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

async function fetchWithRetry(url, attempts = 3) {
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(url, {
        headers: {
          "user-agent":
            "cj-corpus-fetcher/1 (+https://github.com/CalderKnox/cj)",
        },
        redirect: "follow",
      });

      if (response.status === 404) {
        return { ok: false, status: 404, url, error: "not-found" };
      }

      if (response.ok) {
        return { ok: true, response, url };
      }
      lastError = `http-${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }

    await delay(250 * attempt);
  }

  return { ok: false, status: 0, url, error: lastError ?? "fetch-failed" };
}

async function registryMetadata(name, version) {
  const encoded = name.startsWith("@")
    ? `@${encodeURIComponent(name.slice(1))}`
    : encodeURIComponent(name);
  const url = `https://registry.npmjs.org/${encoded}/${encodeURIComponent(version)}`;
  const result = await fetchWithRetry(url);

  if (!result.ok) {
    return { ok: false, error: `registry:${result.error}` };
  }

  const metadata = await result.response.json();

  return { ok: true, metadata, url };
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
    if (typeof candidate === "string" && candidate.endsWith(".js")) {
      return { path: candidate.replace(/^\.\//, ""), via };
    }
  }

  const listing = await fetchWithRetry(
    `https://data.jsdelivr.com/v1/packages/npm/${name}@${version}`
  );

  if (!listing.ok) {
    return null;
  }

  const tree = await listing.response.json();
  const files = flattenTree(tree.files ?? []).filter((file) =>
    file.endsWith(".js")
  );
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

function flattenTree(entries, prefix = "") {
  const files = [];

  for (const entry of entries) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;

    if (entry.type === "directory") {
      files.push(...flattenTree(entry.files ?? [], name));
    } else {
      files.push(name);
    }
  }

  return files;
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

async function fetchEntry(spec) {
  const { name, version } = spec;

  if (typeof name !== "string" || typeof version !== "string") {
    return { ok: false, id: `${name}@${version}`, error: "invalid-spec" };
  }

  const id = `${name.replaceAll("/", "__")}@${version}`;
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

  const resolved = spec.file
    ? { path: spec.file, via: "explicit" }
    : await resolvePath(registry.metadata, name, version);

  if (!resolved) {
    return { ok: false, id, error: "no-js-entry" };
  }

  const url = `https://cdn.jsdelivr.net/npm/${name}@${version}/${resolved.path}`;
  const download = await fetchWithRetry(url);

  if (!download.ok) {
    return { ok: false, id, error: `download:${download.error}` };
  }

  const bytes = Buffer.from(await download.response.arrayBuffer());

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
      licenseSource: `https://registry.npmjs.org/${name}/${version}`,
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
  const registry = await registryMetadata(spec.name, spec.version);

  if (!registry.ok) {
    return known;
  }

  const licenseExpression = licenseOf(registry.metadata);
  const license = selectPermissive(licenseExpression);

  return license ? { ...known, license, licenseExpression } : known;
}

async function main() {
  const argv = process.argv.slice(2);
  const force = argv.includes("--force");
  const only = optionValue(argv, "--only", null);
  const concurrency = Math.max(
    1,
    Math.min(8, Number(optionValue(argv, "--concurrency", "4")) || 4)
  );
  const spec = JSON.parse(fs.readFileSync(PACKAGES_PATH, "utf8"));
  let specs = spec.packages;

  if (only) {
    specs = specs.filter((entry) => entry.name === only);
  }

  fs.mkdirSync(BUNDLE_DIR, { recursive: true });

  const previous = fs.existsSync(MANIFEST_PATH)
    ? JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"))
    : { entries: [] };
  const previousById = new Map(
    (previous.entries ?? []).map((entry) => [entry.id, entry])
  );
  const results = await runPool(specs, concurrency, async (entry) => {
    const id = `${entry.name.replaceAll("/", "__")}@${entry.version}`;
    const known = previousById.get(id);
    const knownFile = known ? path.join(CORPUS_DIR, known.file) : null;

    if (!force && known && knownFile && fs.existsSync(knownFile)) {
      const bytes = fs.readFileSync(knownFile);

      if (sha256(bytes) === known.sha256) {
        const refreshed = await refreshLicense(known, entry);

        return { ok: true, skipped: true, entry: refreshed, bytes };
      }
    }

    return fetchEntry(entry);
  });

  const entries = [];
  const failures = [];

  for (const result of results) {
    if (result.ok) {
      const filePath = path.join(CORPUS_DIR, result.entry.file);

      if (!result.skipped) {
        fs.writeFileSync(filePath, result.bytes);
      }

      entries.push(result.entry);
    } else {
      failures.push({ id: result.id, error: result.error });
    }
  }

  entries.sort((left, right) => left.id.localeCompare(right.id));
  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    maxBytes: MAX_BYTES,
    minBytes: MIN_BYTES,
    entries,
    failures,
  };

  fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);

  const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  process.stdout.write(
    `corpus: ${entries.length} bundles, ${failures.length} failures, ${(totalBytes / 1024 / 1024).toFixed(2)} MiB\n`
  );

  for (const failure of failures) {
    process.stdout.write(`  skip ${failure.id}: ${failure.error}\n`);
  }
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
