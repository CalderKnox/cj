import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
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

/** Manifest size bounds enforced while reading corpus files. */
export interface BundleSizeBounds {
  minBytes: number;
  maxBytes: number;
}

/** Per-bundle measurement options. */
export interface RealBundleMeasurementOptions {
  execute: boolean;
  replays: number;
  maxTimerHorizonMs: number;
  timeoutMs: number;
  minBytes?: number;
  maxBytes?: number;
}

/** Overall fail-closed status of a real-corpus benchmark report. */
export type RealBenchmarkStatus = "pass" | "fail";

/** Approved runtime option caps (safe integers). */
export const REAL_BENCHMARK_LIMITS = Object.freeze({
  maxReplays: 100,
  maxTimeoutMs: 3_600_000,
  maxTimerHorizonMs: 86_400_000,
  maxLimit: 1_000_000,
});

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
  if (!isSafeRelativeFile(file))
    throw new TypeError(`corpus file path escapes corpus/real: ${file}`);
  const base = path.resolve(root, "corpus/real");
  const resolved = path.resolve(base, file);
  if (!resolved.startsWith(`${base}${path.sep}`))
    throw new TypeError(`corpus file path escapes corpus/real: ${file}`);
  return { base, resolved };
}

function checkedPathSegments(root: string, file: string) {
  const { base, resolved } = resolveBundlePath(root, file);
  let realBase: string;
  try {
    realBase = realpathSync(base);
  } catch (error) {
    throw new Error(`corpus/real directory is not accessible: ${file}`, {
      cause: error,
    });
  }
  if (!statSync(realBase).isDirectory())
    throw new Error(`corpus/real is not a directory: ${base}`);
  const relative = path.relative(base, resolved);
  if (
    relative.length === 0 ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    throw new TypeError(`corpus file path escapes corpus/real: ${file}`);
  }
  let current = realBase;
  const segments = relative.split(path.sep);
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    if (!current.startsWith(`${realBase}${path.sep}`))
      throw new TypeError(`corpus file path escapes corpus/real: ${file}`);
    const stats = lstatSync(current);
    if (stats.isSymbolicLink())
      throw new Error(`corpus file path must not contain symlinks: ${file}`);
    if (index === segments.length - 1) {
      if (!stats.isFile())
        throw new Error(`corpus file must be a regular file: ${file}`);
      return current;
    }
    if (!stats.isDirectory())
      throw new Error(`corpus file parent must be a directory: ${file}`);
  }
  throw new Error(`corpus file path has no filename: ${file}`);
}

function readBoundedBytes(fd: number, expected: number, entryId: string) {
  const buffer = Buffer.alloc(expected);
  let offset = 0;
  while (offset < expected) {
    const read = readSync(fd, buffer, offset, expected - offset, offset);
    if (read === 0) break;
    offset += read;
  }
  if (offset !== expected)
    throw new Error(
      `corpus file byte count mismatch for ${entryId}: expected ${expected}, got ${offset}`
    );
  const probe = Buffer.alloc(1);
  if (readSync(fd, probe, 0, 1, expected) > 0)
    throw new Error(
      `corpus file grew while reading for ${entryId}: expected ${expected} bytes`
    );
  return buffer;
}

function assertBounds(bounds: BundleSizeBounds | undefined) {
  if (!bounds) return;
  if (
    !Number.isSafeInteger(bounds.minBytes) ||
    !Number.isSafeInteger(bounds.maxBytes) ||
    bounds.minBytes < 0 ||
    bounds.minBytes > bounds.maxBytes
  ) {
    throw new TypeError(
      "corpus size bounds must satisfy 0 <= minBytes <= maxBytes"
    );
  }
}

function resolvedBounds(root: string, bounds?: BundleSizeBounds) {
  let resolved = bounds;
  if (!resolved && existsSync(path.join(root, "corpus/real/manifest.json"))) {
    resolved = loadRealCorpus(root);
  }
  return resolved;
}

function verifyBundleSource(
  root: string,
  entry: RealCorpusEntry,
  requestedBounds?: BundleSizeBounds
) {
  const bounds = resolvedBounds(root, requestedBounds);
  assertBounds(bounds);
  const resolved = checkedPathSegments(root, entry.file);
  const fd = openSync(
    resolved,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
  );
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile())
      throw new Error(`corpus file must be a regular file: ${entry.file}`);
    if (
      bounds &&
      (stats.size < bounds.minBytes || stats.size > bounds.maxBytes)
    ) {
      throw new Error(
        `corpus file size out of manifest bounds for ${entry.id}: ${stats.size} not in [${bounds.minBytes}, ${bounds.maxBytes}]`
      );
    }
    if (stats.size !== entry.bytes)
      throw new Error(
        `corpus file byte count mismatch for ${entry.id}: expected ${entry.bytes}, got ${stats.size}`
      );
    const bytes = readBoundedBytes(fd, entry.bytes, entry.id);
    const digest = sha256Bytes(bytes);
    if (digest !== entry.sha256)
      throw new Error(
        `corpus file sha256 mismatch for ${entry.id}: expected ${entry.sha256}, got ${digest}`
      );
    return {
      source: bytes.toString("utf8"),
      sha256: digest,
      bytes: bytes.length,
    };
  } finally {
    closeSync(fd);
  }
}

/** Read one corpus file as UTF-8 text after verifying manifest bytes/sha256. */
export function readBundleSource(
  root: string,
  entry: RealCorpusEntry,
  bounds?: BundleSizeBounds
) {
  return verifyBundleSource(root, entry, bounds).source;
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
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new TypeError(
      "corpus manifest maxBytes must be a non-negative safe integer"
    );
  }
  if (!Number.isSafeInteger(minBytes) || minBytes < 0) {
    throw new TypeError(
      "corpus manifest minBytes must be a non-negative safe integer"
    );
  }
  if (minBytes > maxBytes) {
    throw new TypeError("corpus manifest minBytes must not exceed maxBytes");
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
    if (entry.bytes < minBytes || entry.bytes > maxBytes) {
      throw new TypeError(
        `corpus manifest entry bytes out of bounds for ${entry.id}: ${entry.bytes} not in [${minBytes}, ${maxBytes}]`
      );
    }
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

function isDecisionVerdict(value: string) {
  return value === "accept" || value === "reject" || value === "defer";
}

function isDecisionLike(
  value: JsonSerializable
): value is JsonRecord & DecisionLike {
  return (
    isRecord(value) &&
    typeof value.pass === "string" &&
    typeof value.verdict === "string" &&
    isDecisionVerdict(value.verdict) &&
    typeof value.check === "string" &&
    (value.code === null || typeof value.code === "string")
  );
}

/**
 * Extract validated decision entries from a rebuild result.
 *
 * A missing or malformed log is an internal contract violation and fails
 * closed instead of silently contributing zero decisions.
 */
export function decisionEntriesOf(result: ReturnType<typeof rebuildBundle>) {
  const log: JsonSerializable = Reflect.get(result, "decisionLog");
  if (!isRecord(log) || !Array.isArray(log.entries)) {
    throw new TypeError(
      "rebuildBundle() returned an invalid decision log; decision evidence cannot be read"
    );
  }
  const entries: (JsonRecord & DecisionLike)[] = [];
  for (const [index, entry] of log.entries.entries()) {
    if (!isDecisionLike(entry)) {
      throw new TypeError(
        `rebuildBundle() decisionLog entry ${index} is malformed`
      );
    }
    entries.push(entry);
  }
  return entries;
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
    inputBytes: Buffer.byteLength(source, "utf8"),
    outputBytes: Buffer.byteLength(result.code, "utf8"),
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
    outputBytes: Buffer.byteLength(result.code, "utf8"),
    reason: result.audit.rejection
      ? JSON.stringify(result.audit.rejection)
      : null,
  } satisfies RuntimeBundleResult;
}

/** Measure one bundle, optionally executing it in the closed runtime. */
export async function measureRealBundle(
  root: string,
  entry: RealCorpusEntry,
  options: RealBundleMeasurementOptions
) {
  const bounds =
    options.minBytes === undefined && options.maxBytes === undefined
      ? undefined
      : {
          minBytes: options.minBytes ?? 0,
          maxBytes: options.maxBytes ?? Number.MAX_SAFE_INTEGER,
        };
  const verified = verifyBundleSource(root, entry, bounds);
  const source = verified.source;
  const classification = classifyBundle(source);
  let staticResult: StaticBundleResult | null = null;
  let runtime: RuntimeBundleResult | null = null;
  let failureMessage: string | null = null;
  const excludedModule = classification.parseOk && classification.moduleSyntax;
  if (!excludedModule) {
    try {
      staticResult = measureStatic(source);
    } catch (error) {
      failureMessage = error instanceof Error ? error.message : String(error);
    }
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
    sha256: verified.sha256,
    bytes: verified.bytes,
    classification,
    static: staticResult,
    runtime,
    error: failureMessage,
  } satisfies RealBundleResult;
}

function rate(numerator: number, denominator: number) {
  return denominator === 0 ? 0 : numerator / denominator;
}

function isVerifiedRuntime(runtime: RuntimeBundleResult | null) {
  return runtime?.status === "verified" && runtime.equivalence === "equivalent";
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
      if (isVerifiedRuntime(result.runtime)) {
        counts.verified++;
        if (result.runtime?.changed) counts.recovered++;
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
  const verified = eligible.filter((result) =>
    isVerifiedRuntime(result.runtime)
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
    let key: string;
    if (result.error !== null) {
      key = "error";
    } else if (result.runtime === null) {
      key = "not-executed";
    } else if (
      result.runtime.status === "verified" &&
      !isVerifiedRuntime(result.runtime)
    ) {
      key = "unverified";
    } else {
      key = result.runtime.status;
    }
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
  status: RealBenchmarkStatus;
  generatedAt: string;
  corpusHash: string;
  configHash: string;
  config: RealBenchmarkConfig;
  metrics: RealMetrics;
  results: readonly RealBundleResult[];
}

/**
 * Compute the report's fail-closed status from metrics and per-bundle errors.
 */
export function realBenchmarkStatus(
  config: Pick<RealBenchmarkConfig, "execute">,
  metrics: RealMetrics,
  results: readonly RealBundleResult[]
) {
  const hasVerified = config.execute
    ? metrics.verified > 0
    : results.some((result) => result.static?.status === "verified");
  const status: RealBenchmarkStatus =
    results.length === 0 ||
    metrics.eligible === 0 ||
    metrics.runtimeErrors > 0 ||
    results.some((result) => result.error !== null) ||
    !hasVerified
      ? "fail"
      : "pass";
  return status;
}

function validateBenchmarkNumber(value: number, name: string, max: number) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new Error(
      `runRealBenchmark() ${name} must be a positive integer <= ${max}`
    );
  }
}

function canonicalManifestEntry(
  entry: RealCorpusEntry,
  verified: { sha256: string; bytes: number }
) {
  return {
    id: entry.id,
    package: entry.package,
    version: entry.version,
    license: entry.license,
    licenseExpression: entry.licenseExpression,
    licenseSource: entry.licenseSource,
    resolvedPath: entry.resolvedPath,
    resolvedVia: entry.resolvedVia,
    source: {
      kind: entry.source.kind,
      url: entry.source.url,
      registryUrl: entry.source.registryUrl,
      fetchedAt: entry.source.fetchedAt,
    },
    file: entry.file,
    sha256: verified.sha256,
    bytes: verified.bytes,
    notes: entry.notes,
  };
}

function corpusHashOf(
  manifest: RealCorpusManifest,
  verified: ReadonlyMap<string, { sha256: string; bytes: number }>,
  limit: number | null,
  config: RealBenchmarkConfig
) {
  const entries = manifest.entries.map((entry) => {
    const digest = verified.get(entry.id);
    if (
      !digest ||
      digest.sha256 !== entry.sha256 ||
      digest.bytes !== entry.bytes
    ) {
      throw new Error(
        `corpus entry ${entry.id} was not verified against its manifest digest`
      );
    }
    return canonicalManifestEntry(entry, digest);
  });
  const failures = [...manifest.failures].sort(
    (left, right) =>
      compareText(left.id, right.id) || compareText(left.error, right.error)
  );
  return sha256(
    stableStringify({
      schemaVersion: manifest.schemaVersion,
      generatedAt: manifest.generatedAt,
      maxBytes: manifest.maxBytes,
      minBytes: manifest.minBytes,
      entries,
      failures,
      limit,
      config,
    })
  );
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
  validateBenchmarkNumber(replays, "replays", REAL_BENCHMARK_LIMITS.maxReplays);
  if (execute && replays < 2) {
    throw new Error("runRealBenchmark() execute requires replays >= 2");
  }
  validateBenchmarkNumber(
    maxTimerHorizonMs,
    "maxTimerHorizonMs",
    REAL_BENCHMARK_LIMITS.maxTimerHorizonMs
  );
  validateBenchmarkNumber(
    timeoutMs,
    "timeoutMs",
    REAL_BENCHMARK_LIMITS.maxTimeoutMs
  );
  if (
    limit !== null &&
    (!Number.isSafeInteger(limit) ||
      limit <= 0 ||
      limit > REAL_BENCHMARK_LIMITS.maxLimit)
  ) {
    throw new Error(
      `runRealBenchmark() limit must be null or a positive integer <= ${REAL_BENCHMARK_LIMITS.maxLimit}`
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
  if (selected.length === 0) {
    throw new Error(
      "runRealBenchmark() empty selection: selected no corpus entries"
    );
  }
  const verifiedEntries = new Map<string, { sha256: string; bytes: number }>();
  for (const entry of manifest.entries) {
    const verified = verifyBundleSource(root, entry, manifest);
    verifiedEntries.set(entry.id, {
      sha256: verified.sha256,
      bytes: verified.bytes,
    });
  }
  const results: RealBundleResult[] = [];
  for (const [index, entry] of selected.entries()) {
    const result = await measureRealBundle(root, entry, {
      ...config,
      minBytes: manifest.minBytes,
      maxBytes: manifest.maxBytes,
    });
    results.push(result);
    options.onProgress?.(index, selected.length, result);
  }
  const metrics = summarizeRealResults(results);
  const corpusHash = corpusHashOf(manifest, verifiedEntries, limit, config);
  return {
    schemaVersion: 1,
    engine: "cj-real-bundle-benchmark-v1",
    status: realBenchmarkStatus(config, metrics, results),
    generatedAt: new Date().toISOString(),
    corpusHash,
    configHash: sha256(stableStringify(config)),
    config,
    metrics,
    results,
  } satisfies RealBenchmarkReport;
}
