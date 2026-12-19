/* oxlint-disable landmines/no-explicit-return-types, anti-slop/no-unknown-parameters, jsdoc-js/require-jsdoc -- schema boundary parses untrusted versions and pins explicit compatibility contracts */
/**
 * Version registry and fail-closed compatibility matrix for every persisted
 * analysis / restore / engine / V&V document that carries a schema version or
 * an evidence version identity.
 *
 * Rules:
 * - the current value is the only accepted schemaVersion for persisted
 *   artifacts unless an explicit migration is documented here;
 * - unknown kinds and unknown/old/future versions fail closed with a stable
 *   domain error code;
 * - legacy inputs whose schemaVersion field was historically optional
 *   (`analysis.dynamic` / `analysis.trace` raw inputs) are migrated to the
 *   current version; every other missing version is rejected;
 * - any version bump must update this registry, the compatibility matrix, the
 *   corresponding reader test and a baseline-change rationale.
 */

import { CjError } from "./errors.js";

/** Numeric schemaVersion or a string evidence identity version. */
export type SchemaVersionValue = number | string;

/** Policy when the version field is absent from a document. */
export type SchemaMissingPolicy = "reject" | "default-current";

/** Compatibility policy for versions outside `supported`. */
export type SchemaCompatibilityPolicy = "reject" | "migrate-missing";

/** Registry entry for one persisted document kind. */
export interface SchemaVersionEntry {
  readonly field: string;
  readonly current: SchemaVersionValue;
  readonly supported: readonly SchemaVersionValue[];
  readonly missingPolicy: SchemaMissingPolicy;
  readonly policy: SchemaCompatibilityPolicy;
  readonly migration: string;
  readonly document: string;
  readonly sources: readonly string[];
}

/** Compatibility matrix row derived from the registry. */
export interface SchemaCompatibilityRow {
  readonly kind: string;
  readonly field: string;
  readonly current: SchemaVersionValue;
  readonly accepted: readonly SchemaVersionValue[];
  readonly rejected: string;
  readonly missing: SchemaMissingPolicy;
  readonly policy: SchemaCompatibilityPolicy;
  readonly migration: string;
}

function freezeRegistry<Registry extends Record<string, SchemaVersionEntry>>(
  registry: Registry
): Registry {
  for (const entry of Object.values(registry)) {
    Object.freeze(entry.supported);
    Object.freeze(entry.sources);
    Object.freeze(entry);
  }

  Object.freeze(registry);

  return registry;
}

/**
 * Inventory of every schemaVersion / version identity in analysis, restore,
 * engine and V&V. All numeric schema versions are currently 1; bumping one
 * requires an explicit rationale and baseline refresh (see docs/cli.md).
 */
export const SCHEMA_VERSION_REGISTRY = freezeRegistry({
  "analysis.report": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: report documents without schemaVersion 1 are rejected",
    document:
      "analyzeProgram() report and analysis summary (engine cj-analysis)",
    sources: [
      "packages/analysis/src/index.ts",
      "packages/analysis/src/report.ts",
      "packages/analysis/src/analysis-types.ts",
    ],
  },
  "analysis.cfa": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: CFA results require schemaVersion 1",
    document: "control-flow analysis result (engine cj-cfa)",
    sources: ["packages/analysis/src/cfa.ts"],
  },
  "analysis.fuzz": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: fuzz campaign results require schemaVersion 1",
    document: "fuzz campaign plan (engine cj-fuzz-campaign)",
    sources: ["packages/analysis/src/fuzz.ts"],
  },
  "analysis.constraints": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: constraint solver results require schemaVersion 1",
    document: "constraint solve result (engine cj-constraints)",
    sources: [
      "packages/analysis/src/constraints.ts",
      "packages/analysis/src/constraint-types.ts",
    ],
  },
  "analysis.types": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: type inference results require schemaVersion 1",
    document: "type system result (engine cj-types)",
    sources: ["packages/analysis/src/type-system.ts"],
  },
  "analysis.dynamic": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "default-current",
    policy: "migrate-missing",
    migration:
      "missing input schemaVersion is migrated to 1 (legacy observations); explicit versions other than 1 are rejected by the CLI boundary",
    document: "normalized dynamic observations and raw --dynamic input",
    sources: ["packages/analysis/src/dynamic.ts"],
  },
  "analysis.insight": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: insight reports require INSIGHT_SCHEMA_VERSION 1",
    document: "investigate() report (engine cj-insight)",
    sources: [
      "packages/analysis/src/insight.ts",
      "packages/analysis/src/insight-types.ts",
    ],
  },
  "analysis.probe-plan": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: probe plans require schemaVersion 1",
    document: "probe plan result (engine cj-probe-plan)",
    sources: ["packages/analysis/src/probe-plan.ts"],
  },
  "analysis.restore-evidence": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: restore evidence requires schemaVersion 1",
    document: "read-only restore evidence (engine cj-restore-evidence)",
    sources: ["packages/analysis/src/restore-evidence.ts"],
  },
  "analysis.restore-evidence.version": {
    field: "version",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: RESTORE_EVIDENCE_VERSION must match the registry",
    document: "restore evidence companion version",
    sources: ["packages/analysis/src/restore-evidence.ts"],
  },
  "analysis.cpg": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: CPG reports require schemaVersion 1",
    document: "code property graph report (engine cj-cpg)",
    sources: [
      "packages/analysis/src/cpg.ts",
      "packages/analysis/src/analysis-types.ts",
    ],
  },
  "analysis.cpg.version": {
    field: "version",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: CPG_VERSION must match the registry",
    document: "code property graph companion version",
    sources: [
      "packages/analysis/src/cpg.ts",
      "packages/analysis/src/analysis-types.ts",
    ],
  },
  "analysis.cpg-mlir.version": {
    field: "version",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: CPG_MLIR_VERSION must match the registry",
    document: "CPG MLIR-shaped projection version",
    sources: ["packages/analysis/src/cpg-mlir.ts"],
  },
  "analysis.cpg-query": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: CPG slice results require schemaVersion 1",
    document: "CPG backward/forward slice result",
    sources: ["packages/analysis/src/cpg-query.ts"],
  },
  "analysis.trace": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "default-current",
    policy: "migrate-missing",
    migration:
      "raw trace input without schemaVersion is treated as 1; explicit versions other than 1 are rejected by the CLI boundary",
    document: "normalized trace and cross-validation result (engine cj-trace)",
    sources: ["packages/analysis/src/trace.ts"],
  },
  "analysis.ir.version": {
    field: "version",
    current: 2,
    supported: [2],
    missingPolicy: "reject",
    policy: "reject",
    migration:
      "IR v2 is the current module IR; IR v1 evidence is rejected rather than migrated",
    document: "module IR / program IR version",
    sources: [
      "packages/analysis/src/ir.ts",
      "packages/analysis/src/ir-core.ts",
    ],
  },
  "restore.rebuild-audit": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: rebuild audits require schemaVersion 1",
    document: "rebuild audit (engine cj-rebuild)",
    sources: ["packages/restore/src/rebuild.ts"],
  },
  "restore.restore-audit": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: restore audits require schemaVersion 1",
    document: "restore audit (tool cj-restore)",
    sources: ["packages/restore/src/restore.ts"],
  },
  "restore.clean-audit": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: clean audits require schemaVersion 1",
    document: "clean audit (one-stop pipeline)",
    sources: ["packages/restore/src/clean.ts"],
  },
  "restore.prepare-evidence": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: sandbox prepare evidence requires schemaVersion 1",
    document: "sandbox prepare evidence (tool cj-prepare)",
    sources: ["packages/restore/src/clean.ts"],
  },
  "restore.verified-reduction": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: reduction audits require schemaVersion 1",
    document: "verified reduction audit (engine cj-verified-reduction)",
    sources: ["packages/restore/src/verified-reduction.ts"],
  },
  "restore.runtime-trace": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: runtime traces require schemaVersion 1",
    document: "runtime trace evidence (engine cj-runtime-trace)",
    sources: ["packages/restore/src/runtime-instrument.ts"],
  },
  "restore.runtime-fuzz": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: runtime fuzz evidence requires schemaVersion 1",
    document: "runtime fuzz evidence (engine cj-runtime-fuzz)",
    sources: ["packages/restore/src/runtime-fuzz.ts"],
  },
  "restore.analysis-fact": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: stale or unknown analysis facts are refused",
    document: "analysis fact snapshot (engine cj-analysis-fact)",
    sources: ["packages/restore/src/transformer/analysis/facts.ts"],
  },
  "restore.decision": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: decision logs require DECISION_SCHEMA_VERSION 1",
    document: "adjudication decision log and audit projection",
    sources: ["packages/restore/src/model/decision.ts"],
  },
  "restore.runtime-failure": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: runtime failure evidence requires schemaVersion 1",
    document: "structured runtime failure evidence",
    sources: [
      "packages/restore/src/restore.ts",
      "packages/restore/src/clean.ts",
    ],
  },
  "engine.environment": {
    field: "version",
    current: 4,
    supported: [4],
    missingPolicy: "reject",
    policy: "reject",
    migration:
      "none: environment fingerprints with an older version are rejected by environmentHash binding; engine has no schemaVersion documents and binds probe evidence via PROBE_SET_HASH",
    document: "closed-runtime shim environment fingerprint",
    sources: ["packages/engine/src/shim/environment.ts"],
  },
  "vv.config": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: V&V config requires schemaVersion 1",
    document: "V&V configuration",
    sources: [
      "packages/verification/src/vv/config.ts",
      "packages/verification/src/vv/config.json",
    ],
  },
  "vv.evidence-manifest": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: run manifests require schemaVersion 1",
    document: "V&V run manifest",
    sources: [
      "packages/verification/src/vv/evidence.ts",
      "packages/verification/src/vv/run.ts",
      "packages/verification/src/vv/stages/helpers.ts",
    ],
  },
  "vv.stage-evidence": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: stage envelopes and metadata require schemaVersion 1",
    document: "V&V stage evidence envelope and meta",
    sources: [
      "packages/verification/src/vv/evidence.ts",
      "packages/verification/src/vv/stages/helpers.ts",
      "packages/verification/src/vv/run.ts",
    ],
  },
  "vv.api-baseline": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration:
      "none: API baseline must use schemaVersion 1; unknown versions fail closed as api-baseline-invalid",
    document: "public API compatibility baseline",
    sources: [
      "packages/verification/src/vv/baselines/api.json",
      "packages/verification/src/vv/checks/api-compat.ts",
    ],
  },
  "vv.detection-baseline": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: detection baseline requires schemaVersion 1",
    document: "detection baseline",
    sources: [
      "packages/verification/src/vv/baselines/detection.json",
      "packages/verification/src/vv/stages/detect.ts",
    ],
  },
  "vv.test-files-baseline": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration:
      "none: test-files baseline requires schemaVersion 1; loadCorpusFloor and refresh validate it through this registry",
    document: "per-file test count baseline",
    sources: [
      "packages/verification/src/vv/baselines/test-files.json",
      "packages/verification/src/vv/test-lanes/corpus-floor.ts",
      "packages/verification/src/vv/test-manifest-cli.ts",
    ],
  },
  "vv.adjudication": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: adjudication audit requires schemaVersion 1",
    document: "V&V adjudication audit validation",
    sources: ["packages/verification/src/vv/validate/adjudication.ts"],
  },
  "vv.failure-evidence": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration:
      "none: fuzz / property failure artifacts require schemaVersion 1",
    document: "fuzz / property failure evidence artifact",
    sources: [
      "packages/verification/src/vv/test-lanes/failure-evidence.ts",
      "packages/verification/src/vv/test-lanes/fuzz.ts",
      "packages/verification/src/vv/test-lanes/property.ts",
    ],
  },
  "vv.p1d-report-bundle": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: P1-D gate report bundles require schemaVersion 1",
    document: "P1-D tier / coverage / periodic report bundle",
    sources: ["packages/verification/src/vv/test-lanes/tiers.ts"],
  },
  "vv.aborted-status": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: aborted status records require schemaVersion 1",
    document: "V&V aborted run status (aborted.json)",
    sources: ["packages/verification/src/vv/cli.ts"],
  },
  "vv.worktree-digest": {
    field: "digestVersion",
    current: "cj-worktree-v2",
    supported: ["cj-worktree-v2"],
    missingPolicy: "reject",
    policy: "reject",
    migration:
      "none: older worktree digests must be regenerated; missing or mismatched versions fail revalidation",
    document: "worktree digest algorithm identity",
    sources: [
      "packages/verification/src/vv/harness/environment.ts",
      "packages/verification/src/vv/evidence.ts",
    ],
  },
  "verification.certificate": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: certificates require CERTIFICATE_SCHEMA_VERSION 1",
    document: "reconstruction certificate",
    sources: ["packages/verification/src/reconstruction/certificate.ts"],
  },
  "verification.engine-report": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: engine verification reports require schemaVersion 1",
    document: "engine verification report (cj-engine evidence)",
    sources: ["packages/verification/src/engine/report.ts"],
  },
  "verification.engine-failure-evidence": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: engine failure evidence requires schemaVersion 1",
    document: "engine verification failure evidence report",
    sources: ["packages/verification/src/engine/report.ts"],
  },
  "verification.reconstruction-benchmark": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: reconstruction benchmark reports require schemaVersion 1",
    document: "reconstruction benchmark report",
    sources: ["packages/verification/src/reconstruction/benchmark.ts"],
  },
  "verification.real-corpus-manifest": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: real corpus manifests require schemaVersion 1",
    document: "real corpus manifest (corpus/real/manifest.json)",
    sources: ["packages/verification/src/reconstruction/real-corpus.ts"],
  },
  "verification.real-corpus-report": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: real bundle benchmark reports require schemaVersion 1",
    document: "real bundle benchmark report",
    sources: ["packages/verification/src/reconstruction/real-corpus.ts"],
  },
  "verification.performance-report": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: performance experiment reports require schemaVersion 1",
    document: "performance experiment report",
    sources: [
      "packages/verification/src/optimization/perf-metrics.ts",
      "packages/verification/src/optimization/perf-benchmark.ts",
    ],
  },
  "verification.cfa-benchmark": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: benchmark rows require schemaVersion 1",
    document: "CFA scale benchmark result",
    sources: ["packages/verification/src/optimization/cfa-scale-benchmark.ts"],
  },
  "cli.error-envelope": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: stderr JSON error envelopes require schemaVersion 1",
    document: "CLI JSON error envelope on stderr",
    sources: [
      "packages/core/src/errors.ts",
      "packages/cj/src/cli.ts",
      "docs/cli.md",
    ],
  },
  "cli.event-sink": {
    field: "schemaVersion",
    current: 1,
    supported: [1],
    missingPolicy: "reject",
    policy: "reject",
    migration: "none: event sink records require schemaVersion 1",
    document: "redacted deterministic event/metrics JSONL sink",
    sources: [
      "packages/core/src/observability.ts",
      "packages/cj/src/cli.ts",
      "docs/cli.md",
    ],
  },
} as const satisfies Record<string, SchemaVersionEntry>);

/** Known schema registry kinds. */
export type SchemaKind = keyof typeof SCHEMA_VERSION_REGISTRY;

/** Non-throwing validation result for a schema version value. */
export type SchemaCheckResult =
  | {
      readonly ok: true;
      readonly kind: SchemaKind;
      readonly value: SchemaVersionValue;
      readonly migrated: boolean;
    }
  | {
      readonly ok: false;
      readonly code:
        | "CJ_SCHEMA_KIND_UNKNOWN"
        | "CJ_SCHEMA_VERSION_INVALID"
        | "CJ_SCHEMA_VERSION_UNSUPPORTED";
      readonly kind: string;
      readonly field: string;
      readonly expected: SchemaVersionValue | null;
      readonly actual: unknown;
      readonly accepted: readonly SchemaVersionValue[];
      readonly message: string;
    };

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** True when `kind` is a registered schema kind. */
export function isSchemaKind(kind: string): kind is SchemaKind {
  return Object.hasOwn(SCHEMA_VERSION_REGISTRY, kind);
}

/** Return the sorted list of registered schema kinds. */
export function knownSchemaKinds(): readonly SchemaKind[] {
  // SAFETY: Object.keys() enumerates exactly the registry's SchemaKind keys.
  return Object.freeze(
    (Object.keys(SCHEMA_VERSION_REGISTRY) as SchemaKind[]).sort(compareText)
  );
}

/** Look up a registry entry or return null for an unknown kind. */
export function getSchemaEntry(kind: string): SchemaVersionEntry | null {
  if (!isSchemaKind(kind)) {
    return null;
  }

  return SCHEMA_VERSION_REGISTRY[kind];
}

/** Current version for a registered kind; unknown kinds fail closed. */
export function schemaVersionOf(kind: string): SchemaVersionValue {
  const entry = getSchemaEntry(kind);

  if (!entry) {
    throw new CjError(
      "CJ_SCHEMA_KIND_UNKNOWN",
      `Unknown schema kind: ${kind}`,
      { details: { kind } }
    );
  }

  return entry.current;
}

function isVersionValue(value: unknown): value is SchemaVersionValue {
  if (typeof value === "number") {
    return Number.isFinite(value) && Number.isInteger(value) && value >= 0;
  }

  return typeof value === "string" && value.length > 0;
}

/** Check a version value against the fail-closed compatibility matrix. */
export function checkSchemaVersion(
  kind: string,
  value: unknown,
  options: { allowMissing?: boolean } = {}
): SchemaCheckResult {
  if (!isSchemaKind(kind)) {
    return {
      ok: false,
      code: "CJ_SCHEMA_KIND_UNKNOWN",
      kind,
      field: "schemaVersion",
      expected: null,
      actual: value,
      accepted: [],
      message: `Unknown schema kind: ${kind}`,
    };
  }

  const entry = SCHEMA_VERSION_REGISTRY[kind];

  if (value === undefined) {
    const allowMissing =
      options.allowMissing ?? entry.missingPolicy === "default-current";

    if (allowMissing) {
      return {
        ok: true,
        kind,
        value: entry.current,
        migrated: true,
      };
    }

    return {
      ok: false,
      code: "CJ_SCHEMA_VERSION_INVALID",
      kind,
      field: entry.field,
      expected: entry.current,
      actual: value,
      accepted: entry.supported,
      message: `${kind}.${entry.field} is required (expected ${String(entry.current)})`,
    };
  }

  if (!isVersionValue(value)) {
    return {
      ok: false,
      code: "CJ_SCHEMA_VERSION_INVALID",
      kind,
      field: entry.field,
      expected: entry.current,
      actual: value,
      accepted: entry.supported,
      message: `${kind}.${entry.field} must be a non-negative integer or non-empty string`,
    };
  }

  const expectedNumeric = typeof entry.current === "number";

  if (expectedNumeric ? typeof value !== "number" : typeof value !== "string") {
    return {
      ok: false,
      code: "CJ_SCHEMA_VERSION_INVALID",
      kind,
      field: entry.field,
      expected: entry.current,
      actual: value,
      accepted: entry.supported,
      message: expectedNumeric
        ? `${kind}.${entry.field} must be a non-negative integer (expected ${String(entry.current)})`
        : `${kind}.${entry.field} must be a non-empty string (expected ${String(entry.current)})`,
    };
  }

  if (entry.supported.some((supported) => supported === value)) {
    return {
      ok: true,
      kind,
      value,
      migrated: false,
    };
  }

  return {
    ok: false,
    code: "CJ_SCHEMA_VERSION_UNSUPPORTED",
    kind,
    field: entry.field,
    expected: entry.current,
    actual: value,
    accepted: entry.supported,
    message: `${kind}.${entry.field} version ${String(value)} is not supported (expected ${String(entry.current)}; unsupported versions are rejected)`,
  };
}

/** Non-throwing check used by readers that must fail closed on missing fields. */
export function isSchemaVersionSupported(kind: string, value: unknown) {
  return checkSchemaVersion(kind, value, { allowMissing: false }).ok;
}

/** Assert a version value, throwing a stable domain error on rejection. */
export function assertSchemaVersion(
  kind: string,
  value: unknown,
  options: { allowMissing?: boolean } = {}
): SchemaVersionValue {
  const result = checkSchemaVersion(kind, value, options);

  if (result.ok) {
    return result.value;
  }

  throw new CjError(result.code, result.message, {
    details: {
      accepted: [...result.accepted],
      actual: result.actual,
      expected: result.expected,
      field: result.field,
      kind: result.kind,
    },
  });
}

/** Assert the version field of a parsed document, rejecting prototype lookups. */
export function assertDocumentSchemaVersion(
  kind: string,
  document: unknown,
  options: { field?: string; allowMissing?: boolean } = {}
): SchemaVersionValue {
  const entry = getSchemaEntry(kind);

  if (!entry) {
    return assertSchemaVersion(kind, undefined, options);
  }

  const field = options.field ?? entry.field;

  if (
    document === null ||
    typeof document !== "object" ||
    Array.isArray(document)
  ) {
    throw new CjError(
      "CJ_SCHEMA_VERSION_INVALID",
      `${kind} document must be an object`,
      {
        details: {
          actual:
            document === null
              ? "null"
              : Array.isArray(document)
                ? "array"
                : typeof document,
          expected: entry.current,
          field,
          kind,
        },
      }
    );
  }

  let value: SchemaVersionValue | null | undefined = null;

  try {
    value = Object.hasOwn(document, field)
      ? Reflect.get(document, field)
      : undefined;
  } catch {
    throw new CjError(
      "CJ_SCHEMA_VERSION_INVALID",
      `${kind}.${field} could not be read safely`,
      {
        details: {
          expected: entry.current,
          field,
          kind,
        },
      }
    );
  }

  return assertSchemaVersion(kind, value, options);
}

/** Deterministic compatibility matrix derived from the registry. */
export const SCHEMA_COMPATIBILITY_MATRIX: readonly SchemaCompatibilityRow[] =
  Object.freeze(
    knownSchemaKinds().map((kind) => {
      const entry = SCHEMA_VERSION_REGISTRY[kind];

      return Object.freeze({
        kind,
        field: entry.field,
        current: entry.current,
        accepted: entry.supported,
        rejected: "every value not listed in accepted fails closed",
        missing: entry.missingPolicy,
        policy: entry.policy,
        migration: entry.migration,
      });
    })
  );
