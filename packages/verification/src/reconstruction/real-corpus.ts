import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "@babel/parser";
import type { JsonSerializable } from "@cj/engine/hash.js";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import { restoreProgram } from "@cj/restore/restore.js";

import {
  compareText,
  sha256,
  sha256Bytes,
  stableStringify,
} from "../vv/harness/stable.js";

/**
 * Real-bundle corpus, classification and measurement (L0).
 *
 * The corpus lives in `corpus/real/` and is fetched by
 * `scripts/fetch-real-corpus.mjs`, which records the exact URL, fetch time,
 * license and sha256 for every retained file. This module never executes
 * corpus bytes on the host: `restoreProgram()` runs them only inside the
 * quickjs-wasi closed runtime, and the static pass (`rebuildBundle`) never
 * executes input at all.
 */

/** Generator / bundler family detected from the bundle text. */
export type BundleFamily =
  | "webpack"
  | "browserify"
  | "rollup"
  | "esbuild"
  | "vite"
  | "obfuscator-io"
  | "sojson"
  | "jsconfuser"
  | "jsfuck"
  | "vm-bytecode"
  | "unknown";

/** Corpus entry as recorded by the fetcher. */
export interface RealCorpusEntry {
  id: string;
  package: string;
  version: string;
  license: string;
  licenseExpression: string | null;
  licenseSource: string;
  resolvedPath: string;
  resolvedVia: string;
  source: {
    kind: string;
    url: string;
    registryUrl: string;
    fetchedAt: string;
  };
  file: string;
  sha256: string;
  bytes: number;
  notes: string | null;
}

/** Corpus manifest as recorded by the fetcher. */
export interface RealCorpusManifest {
  schemaVersion: number;
  generatedAt: string;
  maxBytes: number;
  minBytes: number;
  entries: readonly RealCorpusEntry[];
  failures: readonly { id: string; error: string }[];
}

/** Packaging format, independent of the generator family. */
export type BundlePackaging = "esm" | "umd" | "cjs" | "iife" | "unknown";

/** Classification result for one bundle. */
export interface BundleClassification {
  family: BundleFamily;
  packaging: BundlePackaging;
  signals: readonly string[];
  parseOk: boolean;
  moduleSyntax: boolean;
  scriptEligible: boolean;
}

/** One rejection-code bucket. */
export interface RejectionBucket {
  check: string;
  code: string;
  count: number;
}

/** Static measurement of one bundle (no execution). */
export interface StaticBundleResult {
  status: string;
  changed: boolean;
  inputBytes: number;
  outputBytes: number;
  decisions: number;
  accepts: number;
  rejects: number;
  acceptBuckets: readonly { pass: string; count: number }[];
  rejectionBuckets: readonly RejectionBucket[];
  refusalBuckets: readonly RejectionBucket[];
}

/** Runtime measurement of one bundle (closed runtime only). */
export interface RuntimeBundleResult {
  status: string;
  equivalence: string;
  changed: boolean;
  outputBytes: number;
  reason: string | null;
}

/** Full per-bundle result. */
export interface RealBundleResult {
  id: string;
  package: string;
  version: string;
  license: string;
  file: string;
  sha256: string;
  bytes: number;
  classification: BundleClassification;
  static: StaticBundleResult | null;
  runtime: RuntimeBundleResult | null;
  error: string | null;
}

interface BundleCounts {
  bundles: number;
  eligible: number;
  verified: number;
  recovered: number;
}

/** Per-family aggregate. */
export interface FamilyMetrics extends BundleCounts {
  family: BundleFamily;
  verifiedRate: number;
  reconstructionRate: number;
}

/** Per-packaging aggregate. */
export interface PackagingMetrics extends BundleCounts {
  packaging: BundlePackaging;
}

/** Three owner-facing metrics plus the prioritization histogram. */
export interface RealMetrics {
  entries: number;
  eligible: number;
  excludedModule: number;
  excludedUnparseable: number;
  runtimeErrors: number;
  verified: number;
  verifiedRate: number;
  recovered: number;
  reconstructionRate: number;
  familyCount: number;
  supportedFamilyCount: number;
  families: readonly FamilyMetrics[];
  packagingCount: number;
  supportedPackagingCount: number;
  packaging: readonly PackagingMetrics[];
  statusDistribution: Readonly<Record<string, number>>;
  totals: {
    inputBytes: number;
    outputBytes: number;
    accepts: number;
    rejects: number;
    acceptsPerBundle: number;
  };
  acceptHistogram: readonly { pass: string; count: number; share: number }[];
  rejectionHistogram: readonly (RejectionBucket & { share: number })[];
}

/** Benchmark configuration; hashed into the report. */
export interface RealBenchmarkConfig {
  replays: number;
  maxTimerHorizonMs: number;
  timeoutMs: number;
  execute: boolean;
  limit: number | null;
}

/** Options for `runRealBenchmark()`. */
export interface RealBenchmarkOptions {
  root?: string;
  execute?: boolean;
  limit?: number | null;
  replays?: number;
  maxTimerHorizonMs?: number;
  timeoutMs?: number;
  onProgress?: (index: number, total: number, result: RealBundleResult) => void;
}

const DEFAULT_OPTIONS = Object.freeze({
  replays: 2,
  maxTimerHorizonMs: 600_000,
  timeoutMs: 5_000,
});

type JsonRecord = Record<string, JsonSerializable>;

/** Resolve the repository root from this module's location. */
export function defaultCorpusRoot() {
  return path.resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
}

function isRecord(value: JsonSerializable | undefined): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: JsonSerializable | undefined, field: string) {
  if (typeof value !== "string") {
    throw new TypeError(`corpus manifest field ${field} must be a string`);
  }

  return value;
}

function readNumber(value: JsonSerializable | undefined, field: string) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`corpus manifest field ${field} must be a number`);
  }

  return value;
}

function isSafeRelativeFile(file: string) {
  if (file.length === 0 || path.isAbsolute(file) || /^[A-Za-z]:/.test(file)) {
    return false;
  }

  const segments = file.split(/[\\/]/);

  return segments.every(
    (segment) => segment.length > 0 && segment !== "." && segment !== ".."
  );
}

function resolveBundlePath(root: string, file: string) {
  if (!isSafeRelativeFile(file)) {
    throw new TypeError(`corpus file path escapes corpus/real: ${file}`);
  }

  const base = path.resolve(root, "corpus/real");
  const resolved = path.resolve(base, file);

  if (!resolved.startsWith(`${base}${path.sep}`)) {
    throw new TypeError(`corpus file path escapes corpus/real: ${file}`);
  }

  return resolved;
}

function readEntry(value: JsonSerializable) {
  if (!isRecord(value)) {
    throw new TypeError("corpus manifest entry must be an object");
  }

  const source = value.source;

  if (!isRecord(source)) {
    throw new TypeError("corpus manifest entry.source must be an object");
  }

  const file = readString(value.file, "file");

  if (!isSafeRelativeFile(file)) {
    throw new TypeError(
      `corpus manifest field file must be a safe relative path: ${file}`
    );
  }

  const digest = readString(value.sha256, "sha256");

  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new TypeError(
      "corpus manifest field sha256 must be 64 lowercase hex"
    );
  }

  const bytes = readNumber(value.bytes, "bytes");

  if (!Number.isInteger(bytes) || bytes < 0) {
    throw new TypeError(
      "corpus manifest field bytes must be a non-negative integer"
    );
  }

  return {
    id: readString(value.id, "id"),
    package: readString(value.package, "package"),
    version: readString(value.version, "version"),
    license: readString(value.license, "license"),
    licenseExpression:
      typeof value.licenseExpression === "string"
        ? value.licenseExpression
        : null,
    licenseSource: readString(value.licenseSource, "licenseSource"),
    resolvedPath: readString(value.resolvedPath, "resolvedPath"),
    resolvedVia: readString(value.resolvedVia, "resolvedVia"),
    source: {
      kind: readString(source.kind, "source.kind"),
      url: readString(source.url, "source.url"),
      registryUrl: readString(source.registryUrl, "source.registryUrl"),
      fetchedAt: readString(source.fetchedAt, "source.fetchedAt"),
    },
    file,
    sha256: digest,
    bytes,
    notes: typeof value.notes === "string" ? value.notes : null,
  } satisfies RealCorpusEntry;
}

/** Load and validate `corpus/real/manifest.json`. */
export function loadRealCorpus(root = defaultCorpusRoot()) {
  const manifestPath = path.join(root, "corpus/real/manifest.json");
  const raw: JsonSerializable = JSON.parse(readFileSync(manifestPath, "utf8"));

  if (!isRecord(raw) || !Array.isArray(raw.entries)) {
    throw new TypeError("corpus manifest must contain an entries array");
  }

  const schemaVersion = readNumber(raw.schemaVersion, "schemaVersion");

  if (schemaVersion !== 1) {
    throw new TypeError("corpus manifest schemaVersion must be 1");
  }

  const maxBytes = readNumber(raw.maxBytes, "maxBytes");
  const minBytes = readNumber(raw.minBytes, "minBytes");

  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new TypeError(
      "corpus manifest maxBytes must be a non-negative integer"
    );
  }

  if (!Number.isInteger(minBytes) || minBytes < 0) {
    throw new TypeError(
      "corpus manifest minBytes must be a non-negative integer"
    );
  }

  if (raw.failures !== undefined && !Array.isArray(raw.failures)) {
    throw new TypeError("corpus manifest failures must be an array");
  }

  const failuresRaw = raw.failures ?? [];
  const failures = failuresRaw.map((failure) => {
    if (!isRecord(failure)) {
      throw new TypeError("corpus manifest failure must be an object");
    }

    return {
      id: readString(failure.id, "failure.id"),
      error: readString(failure.error, "failure.error"),
    };
  });
  const entries = raw.entries.map(readEntry);
  const ids = new Set<string>();

  for (const entry of entries) {
    if (ids.has(entry.id)) {
      throw new TypeError(`duplicate corpus manifest entry id: ${entry.id}`);
    }

    ids.add(entry.id);
  }

  return {
    schemaVersion,
    generatedAt: readString(raw.generatedAt, "generatedAt"),
    maxBytes,
    minBytes,
    entries,
    failures,
  } satisfies RealCorpusManifest;
}

/** Read one corpus file as UTF-8 text after verifying manifest bytes/sha256. */
export function readBundleSource(root: string, entry: RealCorpusEntry) {
  const bytes = readFileSync(resolveBundlePath(root, entry.file));

  if (bytes.length !== entry.bytes) {
    throw new Error(
      `corpus file byte count mismatch for ${entry.id}: expected ${entry.bytes}, got ${bytes.length}`
    );
  }

  const digest = sha256Bytes(bytes);

  if (digest !== entry.sha256) {
    throw new Error(
      `corpus file sha256 mismatch for ${entry.id}: expected ${entry.sha256}, got ${digest}`
    );
  }

  return bytes.toString("utf8");
}

interface FamilySignature {
  family: BundleFamily;
  signals: readonly string[];
}

const FAMILY_SIGNATURES: readonly FamilySignature[] = Object.freeze([
  {
    family: "sojson",
    signals: ["_0x", "while (!![])", "-parseInt("],
  },
  {
    family: "obfuscator-io",
    signals: ["_0x", "while (!![])", "function _0x"],
  },
  {
    family: "jsconfuser",
    signals: ['Function("return this")', "_0x", "String.fromCharCode"],
  },
  {
    family: "webpack",
    signals: [
      "__webpack_require__",
      "__webpack_modules__",
      "webpackChunk",
      "__webpack_exports__",
    ],
  },
  {
    family: "browserify",
    signals: [
      "(function e(t,n,r)",
      "function(require,module,exports)",
      "function(require, module, exports)",
      "require=(function()",
    ],
  },
  {
    family: "vite",
    signals: ["__vite__", "__vitePreload", "__vite__mapDeps"],
  },
  {
    family: "esbuild",
    signals: ["__defProp", "__commonJS", "__toESM", "__copyProps", "__export("],
  },
  {
    family: "rollup",
    signals: [
      "Object.defineProperty(exports, '__esModule'",
      'Object.defineProperty(exports, "__esModule"',
      "(function (global, factory)",
      "typeof exports === 'object' && typeof module !== 'undefined'",
      'typeof exports === "object" && typeof module !== "undefined"',
    ],
  },
]);

const JSFUCK_PATTERN = /^[\s[\]()!+]*$/;

function matchedSignals(source: string, signals: readonly string[]) {
  return signals.filter((signal) => source.includes(signal));
}

const UMD_SIGNALS = Object.freeze([
  "define.amd",
  "typeof define === 'function'",
  'typeof define === "function"',
  "typeof exports === 'object'",
  'typeof exports === "object"',
  "typeof module !== 'undefined'",
  'typeof module !== "undefined"',
]);

const CJS_SIGNALS = Object.freeze([
  "module.exports",
  "exports.default",
  "exports.__esModule",
]);

const IIFE_PATTERN = /^\s*[(!]\s*(?:async\s+)?function\b/;

/** Normalize a `void 0`-style ES5 wrapper; classify packaging independently. */
function detectPackaging(source: string, moduleSyntax: boolean) {
  if (moduleSyntax) {
    return "esm";
  }

  if (matchedSignals(source, UMD_SIGNALS).length > 0) {
    return "umd";
  }

  if (matchedSignals(source, CJS_SIGNALS).length > 0) {
    return "cjs";
  }

  if (IIFE_PATTERN.test(source)) {
    return "iife";
  }

  return "unknown";
}

/**
 * Classify a bundle by content signatures.
 *
 * Ordering is deliberate: obfuscator families are checked before bundler
 * signatures because obfuscated webpack output contains both. A signature is
 * only a family hypothesis; the measurement report records the matched
 * signals so a misclassification is auditable.
 */
export function classifyBundle(source: string) {
  const parsed = parseBundle(source);

  if (source.trim().length > 0 && JSFUCK_PATTERN.test(source)) {
    return {
      family: "jsfuck",
      packaging: detectPackaging(source, parsed.moduleSyntax),
      signals: ["jsfuck-alphabet"],
      parseOk: parsed.parseOk,
      moduleSyntax: parsed.moduleSyntax,
      scriptEligible: parsed.parseOk && !parsed.moduleSyntax,
    } satisfies BundleClassification;
  }

  let best: { signature: FamilySignature; signals: readonly string[] } | null =
    null;

  for (const signature of FAMILY_SIGNATURES) {
    const signals = matchedSignals(source, signature.signals);

    if (signals.length === 0) {
      continue;
    }

    if (best === null || signals.length > best.signals.length) {
      best = { signature, signals };
    }
  }

  return {
    family: best?.signature.family ?? "unknown",
    packaging: detectPackaging(source, parsed.moduleSyntax),
    signals: best?.signals ?? [],
    parseOk: parsed.parseOk,
    moduleSyntax: parsed.moduleSyntax,
    scriptEligible: parsed.parseOk && !parsed.moduleSyntax,
  } satisfies BundleClassification;
}

/**
 * Parse with Babel in `unambiguous` mode. A bundle that fails to parse is
 * excluded rather than counted as a failed reconstruction: the corpus is
 * untrusted input, and a parse failure is a corpus/eligibility fact.
 */
export function parseBundle(source: string) {
  try {
    const ast = parse(source, {
      sourceType: "unambiguous",
      allowReturnOutsideFunction: true,
      errorRecovery: false,
    });

    return { parseOk: true, moduleSyntax: ast.program.sourceType === "module" };
  } catch {
    return { parseOk: false, moduleSyntax: false };
  }
}

interface DecisionLike {
  pass: string;
  verdict: string;
  check: string;
  code: string | null;
}

function isDecisionLike(
  value: JsonSerializable
): value is JsonRecord & DecisionLike {
  return (
    isRecord(value) &&
    typeof value.pass === "string" &&
    typeof value.verdict === "string" &&
    typeof value.check === "string" &&
    (value.code === null || typeof value.code === "string")
  );
}

function decisionEntriesOf(result: ReturnType<typeof rebuildBundle>) {
  const log: JsonSerializable = Reflect.get(result, "decisionLog");

  if (!isRecord(log) || !Array.isArray(log.entries)) {
    return [];
  }

  return log.entries.filter(isDecisionLike);
}

function countBuckets(
  entries: readonly { readonly check: string; readonly code: string | null }[]
) {
  const counts = new Map<string, RejectionBucket>();

  for (const entry of entries) {
    if (entry.code === null) {
      continue;
    }

    const key = `${entry.check}\u0000${entry.code}`;
    const bucket = counts.get(key);

    if (bucket) {
      bucket.count += 1;
    } else {
      counts.set(key, { check: entry.check, code: entry.code, count: 1 });
    }
  }

  return [...counts.values()].sort(
    (left, right) =>
      right.count - left.count ||
      compareText(left.check, right.check) ||
      compareText(left.code, right.code)
  );
}

/** Static measurement: rebuild decisions, no execution. */
export function measureStatic(source: string) {
  const result = rebuildBundle(source, {
    sourceType: "script",
    adjudication: "full",
  });
  const entries = decisionEntriesOf(result);
  const rejects = entries.filter((entry) => entry.verdict === "reject");
  const acceptCounts = new Map<string, number>();

  for (const entry of entries) {
    if (entry.verdict === "accept") {
      acceptCounts.set(entry.pass, (acceptCounts.get(entry.pass) ?? 0) + 1);
    }
  }

  return {
    status: result.audit.status,
    changed: result.code !== source,
    inputBytes: source.length,
    outputBytes: result.code.length,
    decisions: entries.length,
    accepts: entries.filter((entry) => entry.verdict === "accept").length,
    rejects: rejects.length,
    acceptBuckets: [...acceptCounts.entries()]
      .map(([pass, count]) => ({ pass, count }))
      .sort(
        (left, right) =>
          right.count - left.count || compareText(left.pass, right.pass)
      ),
    rejectionBuckets: countBuckets(rejects),
    refusalBuckets: countBuckets(
      (result.audit.refusals ?? []).map((refusal) => ({
        check: refusal.category,
        code: refusal.code,
      }))
    ),
  } satisfies StaticBundleResult;
}

/** Runtime measurement in the closed quickjs runtime. */
export async function measureRuntime(
  source: string,
  config: Pick<
    RealBenchmarkConfig,
    "replays" | "maxTimerHorizonMs" | "timeoutMs"
  >
) {
  const result = await restoreProgram(source, {
    sourceType: "script",
    replays: config.replays,
    adjudication: "full",
    limits: {
      maxTimerHorizonMs: config.maxTimerHorizonMs,
      timeoutMs: config.timeoutMs,
    },
  });

  return {
    status: result.audit.status,
    equivalence: result.audit.equivalence.status,
    changed: result.code !== source,
    outputBytes: result.code.length,
    reason: result.audit.rejection
      ? JSON.stringify(result.audit.rejection)
      : null,
  } satisfies RuntimeBundleResult;
}

/** Measure one bundle, optionally executing it in the closed runtime. */
export async function measureRealBundle(
  root: string,
  entry: RealCorpusEntry,
  options: { execute: boolean } & Pick<
    RealBenchmarkConfig,
    "replays" | "maxTimerHorizonMs" | "timeoutMs"
  >
) {
  const source = readBundleSource(root, entry);
  const classification = classifyBundle(source);
  let staticResult: StaticBundleResult | null = null;
  let runtime: RuntimeBundleResult | null = null;
  let failureMessage: string | null = null;

  try {
    staticResult = measureStatic(source);
  } catch (error) {
    failureMessage = error instanceof Error ? error.message : String(error);
  }

  if (options.execute && classification.scriptEligible && staticResult) {
    try {
      runtime = await measureRuntime(source, options);
    } catch (error) {
      failureMessage = error instanceof Error ? error.message : String(error);
    }
  }

  return {
    id: entry.id,
    package: entry.package,
    version: entry.version,
    license: entry.license,
    file: entry.file,
    sha256: entry.sha256,
    bytes: entry.bytes,
    classification,
    static: staticResult,
    runtime,
    error: failureMessage,
  } satisfies RealBundleResult;
}

function rate(numerator: number, denominator: number) {
  return denominator === 0 ? 0 : numerator / denominator;
}

function groupedCounts<Key extends BundleFamily | BundlePackaging>(
  results: readonly RealBundleResult[],
  keyOf: (result: RealBundleResult) => Key
) {
  const groups = new Map<Key, BundleCounts>();
  for (const result of results) {
    const key = keyOf(result);
    const counts = groups.get(key) ?? {
      bundles: 0,
      eligible: 0,
      verified: 0,
      recovered: 0,
    };
    counts.bundles++;
    if (result.classification.scriptEligible) {
      counts.eligible++;
      if (result.runtime?.status === "verified") {
        counts.verified++;
        if (result.runtime.changed) counts.recovered++;
      }
    }
    groups.set(key, counts);
  }
  return [...groups].sort(([left], [right]) => compareText(left, right));
}

/** Aggregate per-bundle results into the three owner-facing metrics. */
export function summarizeRealResults(results: readonly RealBundleResult[]) {
  const eligible = results.filter(
    (result) => result.classification.scriptEligible
  );
  const excludedModule = results.filter(
    (result) =>
      result.classification.parseOk && result.classification.moduleSyntax
  ).length;
  const excludedUnparseable = results.filter(
    (result) => !result.classification.parseOk
  ).length;
  const verified = eligible.filter(
    (result) => result.runtime?.status === "verified"
  );
  const recovered = verified.filter((result) => result.runtime?.changed);
  const families = groupedCounts(
    results,
    (entry) => entry.classification.family
  ).map(([family, counts]) => ({
    family,
    ...counts,
    verifiedRate: rate(counts.verified, counts.eligible),
    reconstructionRate: rate(counts.recovered, counts.eligible),
  }));
  const packaging = groupedCounts(
    results,
    (entry) => entry.classification.packaging
  ).map(([format, counts]) => ({ packaging: format, ...counts }));
  const supportedFamilyCount = families.filter(
    (family) => family.family !== "unknown" && family.recovered > 0
  ).length;
  const supportedPackagingCount = packaging.filter(
    (format) => format.packaging !== "unknown" && format.recovered > 0
  ).length;
  const statusDistribution: Record<string, number> = {};

  for (const result of results) {
    const key = result.runtime?.status ?? "not-executed";
    statusDistribution[key] = (statusDistribution[key] ?? 0) + 1;
  }

  const rejectionCounts = new Map<string, RejectionBucket>();
  const acceptCounts = new Map<string, number>();
  let inputBytes = 0;
  let outputBytes = 0;
  let accepts = 0;
  let rejects = 0;

  for (const result of results) {
    if (result.static) {
      inputBytes += result.static.inputBytes;
      outputBytes += result.runtime?.outputBytes ?? result.static.outputBytes;
      accepts += result.static.accepts;
      rejects += result.static.rejects;

      for (const bucket of result.static.acceptBuckets) {
        acceptCounts.set(
          bucket.pass,
          (acceptCounts.get(bucket.pass) ?? 0) + bucket.count
        );
      }
    }

    for (const bucket of result.static?.rejectionBuckets ?? []) {
      const key = `${bucket.check}\u0000${bucket.code}`;
      const existing = rejectionCounts.get(key);

      if (existing) {
        existing.count += bucket.count;
      } else {
        rejectionCounts.set(key, { ...bucket });
      }
    }
  }

  const totalRejections = [...rejectionCounts.values()].reduce(
    (sum, bucket) => sum + bucket.count,
    0
  );
  const totalAccepts = [...acceptCounts.values()].reduce(
    (sum, count) => sum + count,
    0
  );
  const acceptHistogram = [...acceptCounts.entries()]
    .map(([pass, count]) => ({
      pass,
      count,
      share: rate(count, totalAccepts),
    }))
    .sort(
      (left, right) =>
        right.count - left.count || compareText(left.pass, right.pass)
    );
  const rejectionHistogram = [...rejectionCounts.values()]
    .map((bucket) => ({
      ...bucket,
      share: rate(bucket.count, totalRejections),
    }))
    .sort(
      (left, right) =>
        right.count - left.count ||
        compareText(left.check, right.check) ||
        compareText(left.code, right.code)
    );

  return {
    entries: results.length,
    eligible: eligible.length,
    excludedModule,
    excludedUnparseable,
    runtimeErrors: results.filter((result) => result.error !== null).length,
    verified: verified.length,
    verifiedRate: rate(verified.length, eligible.length),
    recovered: recovered.length,
    reconstructionRate: rate(recovered.length, eligible.length),
    familyCount: families.length,
    supportedFamilyCount,
    families,
    packagingCount: packaging.length,
    supportedPackagingCount,
    packaging,
    statusDistribution,
    totals: {
      inputBytes,
      outputBytes,
      accepts,
      rejects,
      acceptsPerBundle: rate(accepts, eligible.length),
    },
    acceptHistogram,
    rejectionHistogram,
  } satisfies RealMetrics;
}

/** Report returned by `runRealBenchmark()`. */
export interface RealBenchmarkReport {
  schemaVersion: 1;
  engine: "cj-real-bundle-benchmark-v1";
  generatedAt: string;
  corpusHash: string;
  configHash: string;
  config: RealBenchmarkConfig;
  metrics: RealMetrics;
  results: readonly RealBundleResult[];
}

/**
 * Run the real-bundle benchmark.
 *
 * `execute: false` measures static decisions only (fast, never executes input).
 * `execute: true` additionally runs `restoreProgram()` in the quickjs-wasi
 * closed runtime with `replays >= 2`.
 */
export async function runRealBenchmark(options: RealBenchmarkOptions = {}) {
  const root = options.root ?? defaultCorpusRoot();
  const execute = options.execute ?? false;
  const limit = options.limit ?? null;
  const replays = options.replays ?? DEFAULT_OPTIONS.replays;
  const maxTimerHorizonMs =
    options.maxTimerHorizonMs ?? DEFAULT_OPTIONS.maxTimerHorizonMs;
  const timeoutMs = options.timeoutMs ?? DEFAULT_OPTIONS.timeoutMs;

  if (!Number.isInteger(replays) || replays <= 0) {
    throw new Error("runRealBenchmark() replays must be a positive integer");
  }

  if (execute && replays < 2) {
    throw new Error("runRealBenchmark() execute requires replays >= 2");
  }

  if (!Number.isInteger(maxTimerHorizonMs) || maxTimerHorizonMs <= 0) {
    throw new Error(
      "runRealBenchmark() maxTimerHorizonMs must be a positive integer"
    );
  }

  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("runRealBenchmark() timeoutMs must be a positive integer");
  }

  if (limit !== null && (!Number.isInteger(limit) || limit < 0)) {
    throw new Error(
      "runRealBenchmark() limit must be null or a non-negative integer"
    );
  }

  const config: RealBenchmarkConfig = {
    replays,
    maxTimerHorizonMs,
    timeoutMs,
    execute,
    limit,
  };
  const manifest = loadRealCorpus(root);
  const selected =
    limit === null ? manifest.entries : manifest.entries.slice(0, limit);
  const results: RealBundleResult[] = [];

  for (const [index, entry] of selected.entries()) {
    const result = await measureRealBundle(root, entry, config);

    results.push(result);
    options.onProgress?.(index, selected.length, result);
  }

  const corpusHash = sha256(
    stableStringify(
      manifest.entries.map((entry) => ({
        id: entry.id,
        sha256: entry.sha256,
        bytes: entry.bytes,
      }))
    )
  );

  return {
    schemaVersion: 1,
    engine: "cj-real-bundle-benchmark-v1",
    generatedAt: new Date().toISOString(),
    corpusHash,
    configHash: sha256(stableStringify(config)),
    config,
    metrics: summarizeRealResults(results),
    results,
  } satisfies RealBenchmarkReport;
}
