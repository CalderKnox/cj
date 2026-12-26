/* oxlint-disable landmines/no-explicit-return-types -- tier planning exports explicit fail-closed evidence contracts */

import fs from "node:fs";
import path from "node:path";

import type { JsonObject, JsonSerializable } from "@cj/engine/hash.js";

import { normalizeRepoRelativePath } from "../config.js";
import { createReportSnapshots } from "../harness/report-snapshots.js";
import { compareText, stableStringify } from "../harness/stable.js";
import {
  isLaneFindingList,
  laneCaseCount,
  messageOf,
  readLaneBody,
  readLaneFindings,
} from "../lanes.js";
import type { LaneFinding, LaneResult, LaneTelemetry } from "../lanes.js";
import { getTrustedPeriodicMutationReportSnapshot } from "../mutations/periodic.js";
import type { PeriodicMutationReport } from "../mutations/periodic.js";
import { COVERAGE_PROVIDERS, isTrustedCoverageEvidence } from "./coverage.js";
import type { CoverageEvidenceResult } from "./coverage.js";
import { TEST_LANES } from "./index.js";

/**
 * Test tier planning and telemetry validation (P1-D).
 *
 * Tiers keep CI feedback fast without weakening the full gate:
 * - fast-smoke: tiny deterministic smoke selection;
 * - changed-file: changed production paths mapped to affected verification tests;
 * - full-vv: every test lane and every discovered test file with coverage evidence;
 * - nightly-real-corpus: full-vv plus the real-bundle corpus benchmark.
 *
 * Planning fails closed on unknown tiers, empty lane selections, empty changed
 * file lists, unmapped changed paths, missing coverage evidence and lanes that
 * ran zero cases or skipped validation.
 */

export const TEST_TIERS = [
  "fast-smoke",
  "changed-file",
  "full-vv",
  "nightly-real-corpus",
] as const;

/** 分层测试的四个档位。 */
export type TestTier = (typeof TEST_TIERS)[number];

/** 单个 tier 的定义。 */
export interface TestTierDefinition {
  readonly tier: TestTier;
  readonly lanes: readonly string[];
  readonly testFiles: "all" | "changed" | readonly string[];
  readonly coverageRequired: boolean;
  readonly realCorpus: boolean;
  readonly nightly: boolean;
  readonly slowTestThresholdMs: number;
  readonly rationale: string;
}

const ALL_TEST_LANE_IDS = TEST_LANES.map((lane) => lane.id);

/**
 * 快速 smoke 的显式小样本测试文件。保持小而稳定，完整语义仍由 full-vv 覆盖。
 */
export const FAST_SMOKE_TEST_FILES = [
  "packages/verification/src/vv/test-manifest.test.ts",
] as const;

export const TEST_TIER_DEFINITIONS: readonly TestTierDefinition[] = [
  {
    tier: "fast-smoke",
    lanes: ["test/boundary", "test/compilation"],
    testFiles: FAST_SMOKE_TEST_FILES,
    coverageRequired: false,
    realCorpus: false,
    nightly: false,
    slowTestThresholdMs: 5_000,
    rationale: "fast boundary/compile feedback for every change",
  },
  {
    tier: "changed-file",
    lanes: ["test/boundary", "test/compilation", "test/differential"],
    testFiles: "changed",
    coverageRequired: true,
    realCorpus: false,
    nightly: false,
    slowTestThresholdMs: 10_000,
    rationale: "affected tests plus core semantic lanes for changed files",
  },
  {
    tier: "full-vv",
    lanes: ALL_TEST_LANE_IDS,
    testFiles: "all",
    coverageRequired: true,
    realCorpus: false,
    nightly: false,
    slowTestThresholdMs: 15_000,
    rationale: "complete test lane set with coverage evidence",
  },
  {
    tier: "nightly-real-corpus",
    lanes: ALL_TEST_LANE_IDS,
    testFiles: "all",
    coverageRequired: true,
    realCorpus: true,
    nightly: true,
    slowTestThresholdMs: 30_000,
    rationale: "full V&V plus real-bundle corpus benchmark for scheduled runs",
  },
];

// 注册表是计划与报告的共同校验基准；readonly 不能阻止运行时修改。
for (const definition of TEST_TIER_DEFINITIONS) {
  Object.freeze(definition.lanes);
  if (Array.isArray(definition.testFiles)) {
    Object.freeze(definition.testFiles);
  }
  Object.freeze(definition);
}
Object.freeze(TEST_TIER_DEFINITIONS);

/** 判断字符串是否为已注册 tier。 */
export function isTestTier(value: string): value is TestTier {
  return TEST_TIERS.some((entry) => entry === value);
}

/** 取某个 tier 的定义；未知 tier 返回 null。 */
export function getTierDefinition(tier: string | null | undefined) {
  if (typeof tier !== "string") {
    return null;
  }

  return TEST_TIER_DEFINITIONS.find((entry) => entry.tier === tier) ?? null;
}

function normalizeRepoPath(value: string) {
  const normalized = normalizeRepoRelativePath(value.trim()) ?? "";
  // 去掉 ./ 后才可能露出盘符；C:relative 也不相对于仓库根目录。
  return /^[A-Za-z]:/u.test(normalized) ? "" : normalized;
}

function isTestFile(value: string) {
  return value.endsWith(".test.ts");
}

function fileStem(value: string) {
  const base = path.posix.basename(value);

  return base.replace(/\.(?:test\.)?ts$/u, "");
}

function readIfExists(file: string) {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch {
    return null;
  }
}

function sourceTokens(relativePath: string) {
  const normalized = normalizeRepoPath(relativePath);
  const tokens = new Set<string>();
  const verificationMatch = /^packages\/verification\/src\/(.+)\.ts$/u.exec(
    normalized
  );

  if (verificationMatch?.[1]) {
    const inner = verificationMatch[1];

    tokens.add(inner);
    tokens.add(path.posix.basename(inner));
    tokens.add(`${inner}.js`);
  }

  const packageMatch = /^packages\/([^/]+)\/src\/.+$/u.exec(normalized);

  if (packageMatch?.[1]) {
    tokens.add(`@cj/${packageMatch[1]}`);
    tokens.add(`packages/${packageMatch[1]}/`);
  }

  const stem = fileStem(normalized);

  if (stem.length >= 4) {
    tokens.add(stem);
  }

  return tokens;
}

function codePointBefore(text: string, index: number) {
  if (index <= 0) {
    return "";
  }

  const lastUnit = text.charCodeAt(index - 1);
  const start =
    lastUnit >= 0xdc00 && lastUnit <= 0xdfff ? index - 2 : index - 1;

  return text.slice(start, index);
}

function codePointAfter(text: string, index: number) {
  const codePoint = text.codePointAt(index);

  return codePoint === undefined ? "" : String.fromCodePoint(codePoint);
}

function isIdentifierContinuation(value: string) {
  return value !== "" && /^[\p{L}\p{N}\p{M}\p{Pc}$\u200C\u200D]$/u.test(value);
}

function containsToken(text: string, token: string, kind: "stem" | "source") {
  if (!token) {
    return false;
  }

  let index = text.indexOf(token);

  while (index !== -1) {
    const end = index + token.length;
    const left = codePointBefore(text, index);
    const right = codePointAfter(text, end);

    if (kind === "stem") {
      if (
        (!left || /[-_.]$/u.test(left)) &&
        (!right || /^[-_.]/u.test(right))
      ) {
        return true;
      }
    } else if (
      !isIdentifierContinuation(left) &&
      (token.endsWith("/") || !isIdentifierContinuation(right))
    ) {
      return true;
    }

    index = text.indexOf(token, index + 1);
  }

  return false;
}

/** 变更清单允许任意仓库文件；只有测试文件才能参与候选匹配或被读取。 */
function classifyRepoPaths(
  kind: "change" | "test",
  paths: readonly string[] = []
) {
  const valid = new Set<string>();
  const files = readSelection(paths);
  if (!files) return { ok: false, valid, invalid: null, nonTest: [] };

  const invalid: string[] = [];
  const nonTest: string[] = [];
  for (const file of files) {
    const normalized = normalizeRepoPath(file);
    if (!normalized) {
      invalid.push(file.trim());
    } else if (kind === "test" && !isTestFile(normalized)) {
      nonTest.push(file.trim());
    } else {
      valid.add(normalized);
    }
  }
  return {
    ok: invalid.length === 0,
    valid,
    invalid: invalid.sort(compareText),
    nonTest: nonTest.sort(compareText),
  };
}

function mapChangedTests(
  changes: ReadonlySet<string>,
  discovered: ReadonlySet<string>,
  repoRoot: string | undefined
) {
  const selected = new Set<string>();
  const unmapped = new Set(changes);
  const sources = [];

  for (const file of changes) {
    if (!isTestFile(file)) {
      sources.push({
        file,
        stem: fileStem(file),
        tokens: [...sourceTokens(file)],
      });
    } else if (discovered.has(file)) {
      selected.add(file);
      unmapped.delete(file);
    }
  }

  // 一个测试可同时覆盖多项改动，不能用 selected 的大小判断单个文件是否命中。
  if (sources.length > 0) {
    for (const test of discovered) {
      const stem = fileStem(test);
      const text = repoRoot ? readIfExists(path.resolve(repoRoot, test)) : null;

      for (const change of sources) {
        if (
          containsToken(stem, change.stem, "stem") ||
          (text &&
            change.tokens.some((token) => containsToken(text, token, "source")))
        ) {
          selected.add(test);
          unmapped.delete(change.file);
        }
      }
    }
  }

  return {
    testFiles: [...selected].sort(compareText),
    unmappedFiles: [...unmapped].sort(compareText),
  };
}

/** 返回候选测试的并集。执行前必须通过 resolveTierPlan 检查是否遗漏变更。 */
export function selectChangedTestFiles(
  changedFiles: readonly string[],
  discoveredTestFiles: readonly string[],
  options: { readonly repoRoot?: string } = {}
) {
  const changes = classifyRepoPaths("change", changedFiles);
  const discovered = classifyRepoPaths("test", discoveredTestFiles);
  if (!changes.ok || !discovered.ok) {
    return [];
  }

  return mapChangedTests(changes.valid, discovered.valid, options.repoRoot)
    .testFiles;
}

/** `resolveTierPlan` 的输入。 */
export interface TierPlanInput {
  readonly tier: string;
  readonly changedFiles?: readonly string[];
  readonly discoveredTestFiles?: readonly string[];
  readonly repoRoot?: string;
}

/** 一个 tier 的解析结果；findings 非空时不得执行/通过。 */
export interface TierPlan {
  readonly ok: boolean;
  readonly tier: TestTier | null;
  readonly lanes: readonly string[];
  readonly testFiles: readonly string[];
  readonly coverageRequired: boolean;
  readonly realCorpus: boolean;
  readonly nightly: boolean;
  readonly slowTestThresholdMs: number;
  readonly findings: readonly LaneFinding[];
}

function unknownTierFinding(tier: string): LaneFinding {
  return {
    severity: "error",
    code: "tier-unknown",
    message: `unknown test tier: ${tier}`,
    evidence: { tiers: TEST_TIERS },
  };
}

function validateDefinition(definition: TestTierDefinition) {
  const findings: LaneFinding[] = [];

  if (definition.lanes.length === 0) {
    findings.push({
      severity: "error",
      code: "tier-empty-lanes",
      message: `tier ${definition.tier} selects no lanes`,
    });
  }

  if (new Set(definition.lanes).size !== definition.lanes.length) {
    findings.push({
      severity: "error",
      code: "tier-duplicate-lanes",
      message: `tier ${definition.tier} contains duplicate lanes`,
    });
  }

  for (const laneId of definition.lanes) {
    if (!ALL_TEST_LANE_IDS.includes(laneId)) {
      findings.push({
        severity: "error",
        code: "tier-unknown-lane",
        message: `tier ${definition.tier} references unknown lane: ${laneId}`,
      });
    }
  }

  if (
    !Number.isFinite(definition.slowTestThresholdMs) ||
    definition.slowTestThresholdMs <= 0
  ) {
    findings.push({
      severity: "error",
      code: "tier-invalid-slow-threshold",
      message: `tier ${definition.tier} has invalid slowTestThresholdMs`,
    });
  }

  return findings;
}

/** 解析 tier 计划并校验空 lane / 空 changed-file / 未映射变更。 */
export function resolveTierPlan(input: TierPlanInput): TierPlan {
  const definition = getTierDefinition(input.tier);

  if (!definition) {
    return {
      ok: false,
      tier: null,
      lanes: [],
      testFiles: [],
      coverageRequired: false,
      realCorpus: false,
      nightly: false,
      slowTestThresholdMs: 0,
      findings: [unknownTierFinding(input.tier)],
    };
  }

  const findings = validateDefinition(definition);
  const discovery = classifyRepoPaths("test", input.discoveredTestFiles);
  const invalidDiscovery =
    discovery.invalid === null
      ? null
      : [...discovery.invalid, ...discovery.nonTest].sort(compareText);
  if (!discovery.ok || discovery.nonTest.length > 0) {
    findings.push({
      severity: "error",
      code: "tier-invalid-test-selection",
      message: `tier ${definition.tier} requires a complete list of repository-relative .test.ts paths`,
      evidence: { testFiles: invalidDiscovery },
    });
  }
  let testFiles: readonly string[] = [];

  if (definition.testFiles === "all") {
    testFiles = [...discovery.valid].sort(compareText);

    if (
      discovery.ok &&
      discovery.nonTest.length === 0 &&
      testFiles.length === 0
    ) {
      findings.push({
        severity: "error",
        code: "tier-empty-test-selection",
        message: `tier ${definition.tier} has no discovered test files`,
      });
    }
  } else if (definition.testFiles === "changed") {
    const changes = classifyRepoPaths("change", input.changedFiles);
    if (!changes.ok) {
      findings.push({
        severity: "error",
        code: "tier-invalid-changed-selection",
        message: `tier ${definition.tier} requires a complete list of repository-relative changed paths`,
        evidence: { changedFiles: changes.invalid },
      });
    } else if (changes.valid.size === 0) {
      findings.push({
        severity: "error",
        code: "tier-empty-changed-files",
        message: `tier ${definition.tier} requires at least one changed file`,
      });
    } else if (discovery.ok && discovery.nonTest.length === 0) {
      const mapping = mapChangedTests(
        changes.valid,
        discovery.valid,
        input.repoRoot
      );
      testFiles = mapping.testFiles;

      if (testFiles.length === 0) {
        findings.push({
          severity: "error",
          code: "tier-no-changed-tests",
          message: `tier ${definition.tier} mapped changed files to no verification tests`,
          evidence: { changedFiles: [...changes.valid].sort(compareText) },
        });
      } else if (mapping.unmappedFiles.length > 0) {
        findings.push({
          severity: "error",
          code: "tier-unmapped-changes",
          message: `tier ${definition.tier} left changed files without verification tests`,
          evidence: { unmappedFiles: mapping.unmappedFiles },
        });
      }
    }
  } else {
    testFiles = [...definition.testFiles].map(normalizeRepoPath);

    if (testFiles.length === 0) {
      findings.push({
        severity: "error",
        code: "tier-empty-test-selection",
        message: `tier ${definition.tier} selects no test files`,
      });
    }
  }

  if (testFiles.length > 0 && !validTestSelection(testFiles)) {
    findings.push({
      severity: "error",
      code: "tier-invalid-test-selection",
      message: `tier ${definition.tier} selected a non-test file`,
      evidence: { testFiles },
    });
  }

  return {
    ok: findings.length === 0,
    tier: definition.tier,
    lanes: [...definition.lanes],
    testFiles: findings.length === 0 ? testFiles : [],
    coverageRequired: definition.coverageRequired,
    realCorpus: definition.realCorpus,
    nightly: definition.nightly,
    slowTestThresholdMs: definition.slowTestThresholdMs,
    findings,
  };
}

function validTestSelection(files: readonly string[]) {
  if (!Array.isArray(files) || files.length === 0) {
    return false;
  }

  const selected = new Set(files);
  return (
    selected.size === files.length &&
    [...selected].every(
      (file) =>
        typeof file === "string" &&
        normalizeRepoPath(file) === file &&
        isTestFile(file)
    )
  );
}

function matchesSelection(
  actual: readonly string[],
  expected: readonly string[]
) {
  const selected = new Set(actual);
  return (
    actual.length === expected.length &&
    expected.every((entry) => selected.has(entry))
  );
}

/** 按初始长度复制自有元素，不允许缺项由原型或自定义迭代器补齐。 */
function readSelection(values: readonly string[]) {
  try {
    if (!Array.isArray(values)) return null;
    const count = values.length;
    if (!Number.isSafeInteger(count) || count < 0) return null;
    const entries: string[] = [];
    for (let index = 0; index < count; index++) {
      if (!Object.hasOwn(values, index)) return null;
      const entry = values[index];
      if (typeof entry !== "string") return null;
      entries.push(entry);
    }
    return entries;
  } catch {
    // 不把读取异常前的前缀当作完整清单。
    return null;
  }
}

type TierRunPolicy = Pick<
  TestTierDefinition,
  "tier" | "lanes" | "coverageRequired"
>;

/** 校验完成后只传递注册策略和已核对的 lane 顺序，不再读取调用方的计划。 */
function readRunPolicy(
  plan: TierPlan,
  definition: TestTierDefinition | null
): TierRunPolicy | LaneFinding[] {
  const invalid = (field: keyof TierPlan, empty = false): LaneFinding[] => {
    const tier = definition?.tier ?? "unknown";
    return [
      {
        severity: "error",
        code: empty ? "tier-empty-lanes" : "tier-plan-invalid",
        message: empty
          ? `tier ${tier} selects no lanes`
          : `tier ${tier} has an invalid plan field: ${field}`,
        evidence: { field },
      },
    ];
  };

  const findings = readLaneFindings(plan.findings);
  if (!findings) return invalid("findings");
  if (findings.length > 0) return findings;
  if (plan.ok !== true) return invalid("ok");
  if (!definition) return invalid("tier");

  const lanes = readSelection(plan.lanes);
  if (!lanes || !matchesSelection(lanes, definition.lanes)) {
    return invalid("lanes", lanes?.length === 0);
  }
  for (const field of [
    "coverageRequired",
    "realCorpus",
    "nightly",
    "slowTestThresholdMs",
  ] as const) {
    if (plan[field] !== definition[field]) return invalid(field);
  }

  // 动态选择只能复核形状；原始变更与发现清单由 resolveTierPlan 负责。
  const files = readSelection(plan.testFiles);
  if (
    !files ||
    !validTestSelection(files) ||
    (typeof definition.testFiles !== "string" &&
      !matchesSelection(files, definition.testFiles))
  ) {
    return invalid("testFiles");
  }
  return {
    tier: definition.tier,
    lanes,
    coverageRequired: definition.coverageRequired,
  };
}

/** `validateTierRun` 读取的最小 lane 运行形状。 */
export interface TierLaneRun {
  readonly lanes: readonly LaneResult[];
  readonly missing: readonly string[];
  readonly telemetry: readonly LaneTelemetry[];
}

/** tier 运行的覆盖证据输入。 */
export interface TierCoverageEvidence {
  readonly ok: boolean;
  readonly findings?: readonly LaneFinding[];
}

/** tier 运行的判定结果。 */
export interface TierReport {
  readonly ok: boolean;
  readonly tier: TestTier | null;
  readonly findings: readonly LaneFinding[];
  readonly lanes: readonly LaneTelemetry[];
  readonly summary: {
    readonly total: number;
    readonly passed: number;
    readonly failed: number;
    readonly skipped: number;
    readonly cases: number;
    readonly seed: number | null;
    readonly coverage: boolean | null;
    readonly rssBytes: number | null;
  };
}

const tierReports = createReportSnapshots<TierReport>();

function isFiniteNonNegativeNumber(value: number) {
  return Number.isFinite(value) && value >= 0;
}

function isFiniteNonNegativeInteger(value: number) {
  return isFiniteNonNegativeNumber(value) && Number.isInteger(value);
}

function validLaneCoverage(
  value: JsonSerializable | undefined,
  required: boolean
) {
  return required
    ? value === true
    : value === null || typeof value === "boolean";
}

const RESULT_FIELDS = ["durationMs", "cases", "skipped", "coverage"] as const;
const TELEMETRY_FIELDS = [
  "laneId",
  ...RESULT_FIELDS,
  "seed",
  "rssBytes",
] as const;

/** 只比较本次运行已记录的值，不重新采样 RSS 或从当前环境推断 seed。 */
function telemetryMismatch(
  lane: Pick<LaneResult, "durationMs" | "telemetry">,
  summary: LaneResult["summary"],
  telemetry: LaneTelemetry
) {
  const embedded = lane.telemetry;
  const expected = {
    durationMs: lane.durationMs,
    cases: laneCaseCount(summary),
    skipped: summary.skipped === undefined ? 0 : summary.skipped,
    coverage: summary.coverageOk,
  };
  for (const field of RESULT_FIELDS) {
    if (field === "coverage" && expected.coverage === undefined) {
      continue;
    }
    if (expected[field] !== telemetry[field]) {
      return { source: "result", field };
    }
  }
  if (embedded !== undefined && embedded !== telemetry) {
    for (const field of TELEMETRY_FIELDS) {
      if (embedded?.[field] !== telemetry[field]) {
        return { source: "embedded", field };
      }
    }
  }
  return null;
}

function validateTierCoverage(
  plan: TierRunPolicy,
  coverage: TierCoverageEvidence | null | undefined,
  findings: LaneFinding[]
) {
  if (coverage == null) {
    if (plan.coverageRequired) {
      findings.push({
        severity: "error",
        code: "tier-coverage-missing",
        message: `tier ${plan.tier} requires coverage evidence`,
      });
    }
    return null;
  }

  const { ok, findings: raw = [] } = coverage;
  const diagnostics = readLaneFindings(raw);
  if (ok === true && diagnostics && !hasErrorFinding(diagnostics)) {
    return true;
  }
  // smoke 可以没有覆盖率或明确报告失败，但不能提交矛盾的通过声明。
  if (plan.coverageRequired || ok !== false || !diagnostics) {
    findings.push({
      severity: "error",
      code: "tier-coverage-failed",
      message: `tier ${plan.tier} coverage evidence failed or is inconsistent`,
    });
    for (const finding of diagnostics ?? []) {
      findings.push({ ...finding, severity: "error" });
    }
  }
  return false;
}

/**
 * 校验一次 tier 运行：缺失 lane、失败 / skip lane、零 case、缺失 seed /
 * coverage / RSS 遥测全部 fail-closed。诊断信息只记录，不改变失败判定。
 */
function validateTierRunInternal(
  plan: TierRunPolicy,
  run: TierLaneRun,
  coverage?: TierCoverageEvidence | null
): TierReport {
  const findings: LaneFinding[] = [];
  const expectedLaneIds = new Set(plan.lanes);
  const byId = new Map<string, LaneResult>();

  for (const lane of run.lanes) {
    const { id } = lane;
    if (!expectedLaneIds.has(id)) {
      findings.push({
        severity: "error",
        code: "tier-unexpected-lane-result",
        message: `tier ${plan.tier} emitted an unselected lane result: ${id}`,
        file: id,
        evidence: { expectedLanes: plan.lanes },
      });
    }

    if (byId.has(id)) {
      findings.push({
        severity: "error",
        code: "tier-duplicate-lane-result",
        message: `tier ${plan.tier} emitted duplicate lane result: ${id}`,
        file: id,
      });
      continue;
    }

    byId.set(id, lane);
  }

  const telemetryById = new Map<string, LaneTelemetry>();

  for (const entry of run.telemetry) {
    if (!expectedLaneIds.has(entry.laneId)) {
      findings.push({
        severity: "error",
        code: "tier-unexpected-telemetry",
        message: `tier ${plan.tier} emitted telemetry for an unselected lane: ${entry.laneId}`,
        file: entry.laneId,
        evidence: { expectedLanes: plan.lanes },
      });
    }

    if (telemetryById.has(entry.laneId)) {
      findings.push({
        severity: "error",
        code: "tier-duplicate-telemetry",
        message: `tier ${plan.tier} emitted duplicate telemetry: ${entry.laneId}`,
        file: entry.laneId,
      });
      continue;
    }

    telemetryById.set(entry.laneId, entry);
  }

  for (const missing of run.missing) {
    findings.push({
      severity: "error",
      code: "tier-missing-lane",
      message: `tier ${plan.tier} is missing lane: ${missing}`,
      file: missing,
    });
  }

  const counts = { pass: 0, fail: 0, skip: 0 };
  for (const laneId of plan.lanes) {
    const lane = byId.get(laneId);
    const telemetry = telemetryById.get(laneId);

    if (!lane) {
      findings.push({
        severity: "error",
        code: "tier-lane-not-run",
        message: `selected lane did not run: ${laneId}`,
        file: laneId,
      });
      continue;
    }

    // 先规范化再计数，不能把自称通过的无效结果计入 passed。
    const normalized = readLaneBody(lane, "normalized");
    if (typeof normalized === "string") {
      counts.fail++;
      findings.push({
        severity: "error",
        code: "tier-lane-result-invalid",
        message: normalized,
        file: laneId,
      });
      continue;
    }

    const { status } = normalized;
    counts[status]++;
    if (status === "pass") {
      const mismatch = telemetry
        ? telemetryMismatch(lane, normalized.summary, telemetry)
        : null;
      if (mismatch) {
        findings.push({
          severity: "error",
          code: "tier-telemetry-mismatch",
          message: `selected lane ${laneId} disagrees with ${mismatch.source} telemetry for ${mismatch.field}`,
          file: laneId,
          evidence: mismatch,
        });
      }
    } else {
      findings.push({
        severity: "error",
        code: status === "skip" ? "tier-lane-skipped" : "tier-lane-failed",
        message: `selected lane ${laneId} finished with status ${status}`,
        file: laneId,
      });
    }

    if (!telemetry) {
      findings.push({
        severity: "error",
        code: "tier-telemetry-missing",
        message: `selected lane ${laneId} emitted no telemetry`,
        file: laneId,
      });
      continue;
    }

    if (!validLaneCoverage(telemetry.coverage, plan.coverageRequired)) {
      findings.push({
        severity: "error",
        code: "tier-coverage-telemetry-invalid",
        message: `selected lane ${laneId} emitted invalid coverage telemetry`,
        file: laneId,
        evidence: { field: "coverage", value: telemetry.coverage },
      });
    }

    if (!isFiniteNonNegativeNumber(telemetry.durationMs)) {
      findings.push({
        severity: "error",
        code: "tier-telemetry-invalid",
        message: `selected lane ${laneId} emitted invalid durationMs telemetry`,
        file: laneId,
        evidence: { field: "durationMs", value: telemetry.durationMs },
      });
    }

    if (!isFiniteNonNegativeInteger(telemetry.skipped)) {
      findings.push({
        severity: "error",
        code: "tier-telemetry-invalid",
        message: `selected lane ${laneId} emitted invalid skipped telemetry`,
        file: laneId,
        evidence: { field: "skipped", value: telemetry.skipped },
      });
    }

    if (!isFiniteNonNegativeInteger(telemetry.cases) || telemetry.cases <= 0) {
      findings.push({
        severity: "error",
        code: "tier-lane-no-cases",
        message: `selected lane ${laneId} executed zero or invalid cases`,
        file: laneId,
      });
    }

    if (
      telemetry.seed !== null &&
      !isFiniteNonNegativeInteger(telemetry.seed)
    ) {
      findings.push({
        severity: "error",
        code: "tier-seed-invalid",
        message: `selected lane ${laneId} emitted invalid seed evidence`,
        file: laneId,
        evidence: { field: "seed", value: telemetry.seed },
      });
    }

    if (
      (laneId === "test/fuzz" || laneId === "test/property") &&
      telemetry.seed === null
    ) {
      findings.push({
        severity: "error",
        code: "tier-seed-missing",
        message: `selected lane ${laneId} emitted no seed evidence`,
        file: laneId,
      });
    }

    if (
      telemetry.rssBytes === null ||
      !isFiniteNonNegativeInteger(telemetry.rssBytes) ||
      telemetry.rssBytes <= 0
    ) {
      findings.push({
        severity: "error",
        code: "tier-rss-missing",
        message: `selected lane ${laneId} emitted no valid RSS evidence`,
        file: laneId,
      });
    }
  }

  const coverageOk = validateTierCoverage(plan, coverage, findings);

  const telemetry = plan.lanes
    .map((laneId) => telemetryById.get(laneId))
    .filter((entry): entry is LaneTelemetry => entry !== undefined);
  const seedValues = [
    ...new Set(
      telemetry
        .map((entry) => entry.seed)
        .filter(
          (seed): seed is number =>
            seed !== null && isFiniteNonNegativeInteger(seed)
        )
    ),
  ];

  const report: TierReport = {
    ok: findings.length === 0,
    tier: plan.tier,
    findings,
    lanes: telemetry,
    summary: {
      total: plan.lanes.length,
      passed: counts.pass,
      failed: counts.fail,
      skipped: counts.skip,
      cases: telemetry.reduce(
        (sum, entry) =>
          sum + (isFiniteNonNegativeInteger(entry.cases) ? entry.cases : 0),
        0
      ),
      seed: seedValues.length === 0 ? null : (seedValues[0] ?? null),
      coverage: coverageOk,
      rssBytes:
        telemetry.length === 0
          ? null
          : Math.max(
              ...telemetry.map((entry) =>
                entry.rssBytes !== null &&
                isFiniteNonNegativeInteger(entry.rssBytes)
                  ? entry.rssBytes
                  : 0
              )
            ),
    },
  };

  return tierReports.record(report);
}

/** 计划不成立或运行数据不可读时，没有可采信的执行范围。 */
function rejectedTierRun(
  tier: TestTier | null,
  findings: LaneFinding[]
): TierReport {
  return {
    ok: false,
    tier,
    findings,
    lanes: [],
    summary: {
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      cases: 0,
      seed: null,
      coverage: null,
      rssBytes: null,
    },
  };
}

/** 对调用方提交的运行数据提供最外层 fail-closed 边界。 */
export function validateTierRun(
  plan: TierPlan,
  run: TierLaneRun,
  coverage?: TierCoverageEvidence | null
): TierReport {
  let tier: TestTier | null = null;
  try {
    const definition = getTierDefinition(plan.tier);
    tier = definition?.tier ?? null;
    const policy = readRunPolicy(plan, definition);
    return Array.isArray(policy)
      ? rejectedTierRun(tier, policy)
      : validateTierRunInternal(policy, run, coverage);
  } catch (error) {
    return rejectedTierRun(tier, [
      {
        severity: "error",
        code: "tier-run-invalid",
        message: `tier run validation threw: ${messageOf(error)}`,
      },
    ]);
  }
}

/** 渲染分层运行报告，便于 CI / 本地诊断。 */
export function formatTierReport(report: TierReport) {
  const lines = [
    `TIER ${report.ok ? "PASS" : "FAIL"} ${report.tier ?? "unknown"}`,
    `  lanes=${report.summary.passed}/${report.summary.total} failed=${report.summary.failed} skipped=${report.summary.skipped} cases=${report.summary.cases} seed=${String(report.summary.seed)} coverage=${String(report.summary.coverage)} rss=${String(report.summary.rssBytes)}`,
  ];

  for (const lane of report.lanes) {
    lines.push(
      `  - ${lane.laneId} duration=${lane.durationMs}ms seed=${String(lane.seed)} cases=${lane.cases} skipped=${lane.skipped} coverage=${String(lane.coverage)} rss=${String(lane.rssBytes)}`
    );
  }

  for (const finding of report.findings) {
    lines.push(`  ! ${finding.code}: ${finding.message}`);
  }

  return lines.join("\n");
}

/** P1-D 报告 bundle 的 schema 版本。 */
export const P1D_REPORT_SCHEMA_VERSION = 1;

/** 单一 P1-D 门禁评估入口覆盖的 gate 名称。 */
export const P1D_GATE_NAMES = ["tier", "coverage", "periodic"] as const;

/** P1-D 三类报告的聚合输入；缺失任一报告都失败关闭。 */
export interface P1dReportBundle {
  readonly schemaVersion: number;
  readonly tier?: TierReport | null;
  readonly coverage?: CoverageEvidenceResult | null;
  readonly periodic?: PeriodicMutationReport | null;
}

/** 评估时单独传入原始返回值；序列化后的 tier / periodic 不能用作原件。 */
export interface P1dReportEvaluationOptions {
  readonly coverageEvidence: CoverageEvidenceResult | null | undefined;
  readonly trustedTierReport: TierReport | null | undefined;
  readonly trustedPeriodicReport: PeriodicMutationReport | null | undefined;
}

/** 聚合门禁评估结果。 */
export interface P1dGateEvaluation {
  readonly ok: boolean;
  readonly schemaVersion: typeof P1D_REPORT_SCHEMA_VERSION;
  readonly gates: {
    readonly tier: boolean;
    readonly coverage: boolean;
    readonly periodic: boolean;
  };
  readonly findings: readonly LaneFinding[];
}

function isRecordValue(
  value: JsonSerializable | undefined
): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findingCodes(findings: readonly LaneFinding[]) {
  return findings.map((finding) => finding.code);
}

function hasErrorFinding(findings: readonly LaneFinding[]) {
  return findings.some((finding) => finding.severity === "error");
}

function isNonNegativeIntegerValue(
  value: JsonSerializable | undefined
): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
  );
}

function isFiniteNonNegativeNumberValue(
  value: JsonSerializable | undefined
): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isValidTierLaneTelemetry(
  entry: JsonSerializable | undefined,
  coverageRequired = false
) {
  if (!isRecordValue(entry)) {
    return false;
  }

  const seedLane =
    entry.laneId === "test/fuzz" || entry.laneId === "test/property";

  return (
    typeof entry.laneId === "string" &&
    entry.laneId.trim() !== "" &&
    isFiniteNonNegativeNumberValue(entry.durationMs) &&
    isNonNegativeIntegerValue(entry.cases) &&
    entry.cases > 0 &&
    isNonNegativeIntegerValue(entry.skipped) &&
    (entry.seed === null ? !seedLane : isNonNegativeIntegerValue(entry.seed)) &&
    validLaneCoverage(entry.coverage, coverageRequired) &&
    isNonNegativeIntegerValue(entry.rssBytes) &&
    entry.rssBytes > 0
  );
}

function pushReportInvalid(
  findings: LaneFinding[],
  gate: "tier" | "coverage" | "periodic",
  message: string
) {
  findings.push({
    severity: "error",
    code: `p1d-${gate}-report-invalid`,
    message,
    file: gate,
  });
}

function matchesTrustedReportSnapshot(
  raw: JsonSerializable | undefined,
  snapshot: string | undefined
) {
  if (snapshot === undefined) {
    return false;
  }

  try {
    return stableStringify(raw) === snapshot;
  } catch {
    return false;
  }
}

function evaluateTierGateReport(
  raw: JsonSerializable | undefined,
  findings: LaneFinding[],
  snapshot: string | undefined
): boolean {
  if (raw === null || raw === undefined) {
    findings.push({
      severity: "error",
      code: "p1d-tier-evidence-missing",
      message:
        "P1-D tier report is missing; refusing to assume the tier gate passed",
      file: "tier",
    });
    return false;
  }

  if (!isRecordValue(raw)) {
    pushReportInvalid(findings, "tier", "P1-D tier report must be an object");
    return false;
  }

  const reportOk = raw.ok;
  const reportFindings = raw.findings;
  const summary = raw.summary;

  if (
    typeof reportOk !== "boolean" ||
    !isLaneFindingList(reportFindings) ||
    !Array.isArray(raw.lanes) ||
    !isRecordValue(summary)
  ) {
    pushReportInvalid(
      findings,
      "tier",
      "P1-D tier report is missing required fields"
    );
    return false;
  }

  if (!reportOk) {
    findings.push({
      severity: "error",
      code: "p1d-tier-failed",
      message: "P1-D tier report did not pass",
      file: "tier",
      evidence: { codes: findingCodes(reportFindings) },
    });
    return false;
  }

  if (hasErrorFinding(reportFindings)) {
    pushReportInvalid(
      findings,
      "tier",
      "P1-D tier report claims ok with error findings"
    );
    return false;
  }

  if (typeof raw.tier !== "string" || !isTestTier(raw.tier)) {
    pushReportInvalid(
      findings,
      "tier",
      "P1-D tier report names an unknown tier"
    );
    return false;
  }

  const definition = getTierDefinition(raw.tier);
  const total = summary.total;
  const passed = summary.passed;
  const failed = summary.failed;
  const skipped = summary.skipped;
  const cases = summary.cases;

  if (
    !definition ||
    !isNonNegativeIntegerValue(total) ||
    !isNonNegativeIntegerValue(passed) ||
    !isNonNegativeIntegerValue(failed) ||
    !isNonNegativeIntegerValue(skipped) ||
    !isNonNegativeIntegerValue(cases) ||
    (summary.seed !== null && !isNonNegativeIntegerValue(summary.seed)) ||
    (summary.coverage !== null && typeof summary.coverage !== "boolean") ||
    (summary.rssBytes !== null && !isNonNegativeIntegerValue(summary.rssBytes))
  ) {
    pushReportInvalid(
      findings,
      "tier",
      "P1-D tier report summary is malformed"
    );
    return false;
  }

  if (
    !Array.isArray(raw.lanes) ||
    !raw.lanes.every((entry) =>
      isValidTierLaneTelemetry(entry, definition.coverageRequired)
    )
  ) {
    pushReportInvalid(
      findings,
      "tier",
      "P1-D tier report lane telemetry is malformed"
    );
    return false;
  }

  if (
    total <= 0 ||
    passed !== total ||
    failed !== 0 ||
    skipped !== 0 ||
    cases <= 0
  ) {
    pushReportInvalid(
      findings,
      "tier",
      "P1-D tier report summary is inconsistent with an ok tier run"
    );
    return false;
  }

  const laneIds = new Set<string>();
  let laneCasesTotal = 0;
  let laneRssBytesMax = 0;
  let laneSeed: number | null = null;

  for (const entry of raw.lanes) {
    if (!isRecordValue(entry) || typeof entry.laneId !== "string") {
      pushReportInvalid(
        findings,
        "tier",
        "P1-D tier report lane telemetry is malformed"
      );
      return false;
    }

    if (laneIds.has(entry.laneId)) {
      pushReportInvalid(
        findings,
        "tier",
        `P1-D tier report contains a duplicate lane id: ${entry.laneId}`
      );
      return false;
    }

    laneIds.add(entry.laneId);

    if (isNonNegativeIntegerValue(entry.cases)) {
      laneCasesTotal += entry.cases;
    }

    if (
      isNonNegativeIntegerValue(entry.rssBytes) &&
      entry.rssBytes > laneRssBytesMax
    ) {
      laneRssBytesMax = entry.rssBytes;
    }

    if (laneSeed === null && isNonNegativeIntegerValue(entry.seed)) {
      laneSeed = entry.seed;
    }
  }

  const expectedLaneIds = definition.lanes;
  const missingLaneIds = expectedLaneIds.filter(
    (laneId) => !laneIds.has(laneId)
  );
  const unknownLaneIds = [...laneIds].filter(
    (laneId) => !expectedLaneIds.includes(laneId)
  );

  if (
    raw.lanes.length !== expectedLaneIds.length ||
    laneIds.size !== expectedLaneIds.length ||
    missingLaneIds.length > 0 ||
    unknownLaneIds.length > 0 ||
    total !== raw.lanes.length ||
    summary.total !== expectedLaneIds.length
  ) {
    pushReportInvalid(
      findings,
      "tier",
      `P1-D tier report lanes do not match tier ${definition.tier}: expected ${expectedLaneIds.length} lane(s), got ${raw.lanes.length}`
    );
    return false;
  }

  if (definition.coverageRequired && summary.coverage !== true) {
    pushReportInvalid(
      findings,
      "tier",
      `P1-D tier ${definition.tier} requires passing coverage evidence`
    );
    return false;
  }

  if (
    summary.cases !== laneCasesTotal ||
    summary.seed !== laneSeed ||
    summary.rssBytes !== laneRssBytesMax
  ) {
    pushReportInvalid(
      findings,
      "tier",
      "P1-D tier report summary telemetry does not match lane telemetry"
    );
    return false;
  }

  if (
    typeof summary.rssBytes !== "number" ||
    !Number.isFinite(summary.rssBytes) ||
    !Number.isInteger(summary.rssBytes) ||
    summary.rssBytes <= 0
  ) {
    pushReportInvalid(
      findings,
      "tier",
      "P1-D tier report is missing RSS telemetry"
    );
    return false;
  }

  if (!matchesTrustedReportSnapshot(raw, snapshot)) {
    pushReportInvalid(
      findings,
      "tier",
      "P1-D tier report is not the exact output of validateTierRun()"
    );
    return false;
  }

  return true;
}

function evaluateCoverageGateReport(
  raw: JsonSerializable | undefined,
  findings: LaneFinding[],
  trustedCoverage: CoverageEvidenceResult | null | undefined
): boolean {
  if (raw === null || raw === undefined) {
    findings.push({
      severity: "error",
      code: "p1d-coverage-evidence-missing",
      message:
        "P1-D coverage report is missing; refusing to assume the coverage gate passed",
      file: "coverage",
    });
    return false;
  }

  if (!isRecordValue(raw)) {
    pushReportInvalid(
      findings,
      "coverage",
      "P1-D coverage report must be an object"
    );
    return false;
  }

  const reportOk = raw.ok;
  const reportFindings = raw.findings;

  if (typeof reportOk !== "boolean" || !isLaneFindingList(reportFindings)) {
    pushReportInvalid(
      findings,
      "coverage",
      "P1-D coverage report is missing required fields"
    );
    return false;
  }

  if (!reportOk) {
    findings.push({
      severity: "error",
      code: "p1d-coverage-failed",
      message: "P1-D coverage report did not pass",
      file: "coverage",
      evidence: { codes: findingCodes(reportFindings) },
    });
    return false;
  }

  if (hasErrorFinding(reportFindings)) {
    pushReportInvalid(
      findings,
      "coverage",
      "P1-D coverage report claims ok with error findings"
    );
    return false;
  }

  const provider = raw.provider;

  if (
    typeof provider !== "string" ||
    !COVERAGE_PROVIDERS.some((entry) => entry === provider)
  ) {
    pushReportInvalid(
      findings,
      "coverage",
      "P1-D coverage report names an unsupported provider"
    );
    return false;
  }

  if (typeof raw.evidencePath !== "string" || raw.evidencePath.trim() === "") {
    pushReportInvalid(
      findings,
      "coverage",
      "P1-D coverage report is missing its evidence path"
    );
    return false;
  }

  if (raw.kind !== "summary" && raw.kind !== "final") {
    pushReportInvalid(
      findings,
      "coverage",
      "P1-D coverage report kind must be summary or final"
    );
    return false;
  }

  if (!isTrustedCoverageEvidence(trustedCoverage)) {
    pushReportInvalid(
      findings,
      "coverage",
      "P1-D coverage report is not backed by checkCoverageEvidence()"
    );
    return false;
  }

  let matchesTrustedEvidence = false;

  try {
    matchesTrustedEvidence =
      stableStringify(raw) === stableStringify(trustedCoverage);
  } catch {
    matchesTrustedEvidence = false;
  }

  if (!matchesTrustedEvidence) {
    pushReportInvalid(
      findings,
      "coverage",
      "P1-D coverage report does not match trusted coverage evidence"
    );
    return false;
  }

  return true;
}

function evaluatePeriodicGateReport(
  raw: JsonSerializable | undefined,
  findings: LaneFinding[],
  snapshot: string | undefined
): boolean {
  if (raw === null || raw === undefined) {
    findings.push({
      severity: "error",
      code: "p1d-periodic-evidence-missing",
      message:
        "P1-D periodic mutation report is missing; refusing to assume the mutation gate passed",
      file: "periodic",
    });
    return false;
  }

  if (!isRecordValue(raw)) {
    pushReportInvalid(
      findings,
      "periodic",
      "P1-D periodic mutation report must be an object"
    );
    return false;
  }

  const reportOk = raw.ok;
  const due = raw.due;
  const minKillRate = raw.minKillRate;
  const intervalDays = raw.intervalDays;
  const formatted = raw.formatted;
  const reportFindings = raw.findings;
  const summary = raw.summary;

  if (
    typeof reportOk !== "boolean" ||
    typeof due !== "boolean" ||
    typeof minKillRate !== "number" ||
    !Number.isFinite(minKillRate) ||
    minKillRate < 0 ||
    minKillRate > 1 ||
    !isNonNegativeIntegerValue(intervalDays) ||
    intervalDays < 1 ||
    typeof formatted !== "string" ||
    formatted.trim() === "" ||
    !isLaneFindingList(reportFindings) ||
    !isRecordValue(summary)
  ) {
    pushReportInvalid(
      findings,
      "periodic",
      "P1-D periodic mutation report is missing required fields"
    );
    return false;
  }

  const total = summary.total;
  const killed = summary.killed;
  const escaped = summary.escaped;
  const invalidOriginals = summary.invalidOriginals;
  const infrastructureFailures = summary.infrastructureFailures;
  const notExecuted = summary.notExecuted;
  const killRate = summary.killRate;
  const executedKillRate = summary.executedKillRate;
  const counts = summary.counts;
  const countFields = [
    "detected",
    "notDetected",
    "invalidOriginal",
    "infrastructureFailure",
    "noTests",
    "timedOut",
    "invalidReport",
  ] as const;

  if (
    !isNonNegativeIntegerValue(total) ||
    !isNonNegativeIntegerValue(killed) ||
    !Array.isArray(escaped) ||
    !Array.isArray(invalidOriginals) ||
    !Array.isArray(infrastructureFailures) ||
    !Array.isArray(notExecuted) ||
    (killRate !== null &&
      (typeof killRate !== "number" || !Number.isFinite(killRate))) ||
    (executedKillRate !== null &&
      (typeof executedKillRate !== "number" ||
        !Number.isFinite(executedKillRate))) ||
    !isRecordValue(counts) ||
    !countFields.every((field) => isNonNegativeIntegerValue(counts[field]))
  ) {
    pushReportInvalid(
      findings,
      "periodic",
      "P1-D periodic mutation summary is malformed"
    );
    return false;
  }

  if (!reportOk) {
    findings.push({
      severity: "error",
      code: "p1d-periodic-failed",
      message: "P1-D periodic mutation report did not pass",
      file: "periodic",
      evidence: { codes: findingCodes(reportFindings) },
    });
    return false;
  }

  if (hasErrorFinding(reportFindings)) {
    pushReportInvalid(
      findings,
      "periodic",
      "P1-D periodic mutation report claims ok with error findings"
    );
    return false;
  }

  if (
    total <= 0 ||
    killed !== total ||
    escaped.length > 0 ||
    invalidOriginals.length > 0 ||
    infrastructureFailures.length > 0 ||
    notExecuted.length > 0 ||
    killRate !== 1 ||
    executedKillRate !== 1 ||
    counts.detected !== total ||
    counts.notDetected !== 0 ||
    counts.invalidOriginal !== 0 ||
    counts.infrastructureFailure !== 0 ||
    counts.noTests !== 0 ||
    counts.timedOut !== 0 ||
    counts.invalidReport !== 0
  ) {
    pushReportInvalid(
      findings,
      "periodic",
      "P1-D periodic mutation report is inconsistent with a full kill"
    );
    return false;
  }

  if (!matchesTrustedReportSnapshot(raw, snapshot)) {
    pushReportInvalid(
      findings,
      "periodic",
      "P1-D periodic mutation report is not the exact output of evaluatePeriodicMutationRun()"
    );
    return false;
  }

  return true;
}

/**
 * P1-D 进程内聚合门禁。tier / periodic 须为选定生产者的原件且与快照一致；
 * coverage 须与受信 checker 结果一致。仅凭持久化的 bundle 不能证明来源。
 */
export function evaluateP1dReports(
  bundle: P1dReportBundle | null | undefined,
  options: P1dReportEvaluationOptions
): P1dGateEvaluation {
  const findings: LaneFinding[] = [];

  if (bundle === null || bundle === undefined) {
    findings.push({
      severity: "error",
      code: "p1d-report-bundle-missing",
      message:
        "P1-D report bundle is missing; refusing to assume any tier, coverage or periodic gate passed",
    });
    return {
      ok: false,
      schemaVersion: P1D_REPORT_SCHEMA_VERSION,
      gates: { tier: false, coverage: false, periodic: false },
      findings,
    };
  }

  let raw: JsonSerializable;
  let tierSnapshot: string | undefined;
  let periodicSnapshot: string | undefined;
  let coverageEvidence: CoverageEvidenceResult | null | undefined;

  try {
    // 在序列化前绑定自有数据属性，不二次读取可能返回不同对象的 getter。
    const { tier, periodic } = Object.getOwnPropertyDescriptors(bundle);
    tierSnapshot = tierReports.lookup(tier?.value, options?.trustedTierReport);
    periodicSnapshot = getTrustedPeriodicMutationReportSnapshot(
      periodic?.value,
      options?.trustedPeriodicReport
    );
    coverageEvidence = options?.coverageEvidence;

    // SAFETY: JSON serialization produces JSON values; validators re-check shape.
    // Non-finite numbers (NaN/Infinity) are replaced with an object sentinel so
    // JSON does not silently coerce them to null and they fail validation closed.
    raw = JSON.parse(
      JSON.stringify(
        bundle,
        (_key: string, value: JsonSerializable): JsonSerializable =>
          typeof value === "number" && !Number.isFinite(value)
            ? { nonFiniteNumber: String(value) }
            : value
      )
    ) as JsonSerializable;
  } catch (error) {
    findings.push({
      severity: "error",
      code: "p1d-report-bundle-invalid",
      message: `P1-D report bundle cannot be serialized: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
    return {
      ok: false,
      schemaVersion: P1D_REPORT_SCHEMA_VERSION,
      gates: { tier: false, coverage: false, periodic: false },
      findings,
    };
  }

  if (!isRecordValue(raw)) {
    findings.push({
      severity: "error",
      code: "p1d-report-bundle-invalid",
      message: "P1-D report bundle must be a JSON object",
    });
    return {
      ok: false,
      schemaVersion: P1D_REPORT_SCHEMA_VERSION,
      gates: { tier: false, coverage: false, periodic: false },
      findings,
    };
  }

  const schemaVersion = raw.schemaVersion;
  const schemaOk = schemaVersion === P1D_REPORT_SCHEMA_VERSION;

  if (!schemaOk) {
    findings.push({
      severity: "error",
      code: "p1d-schema-unsupported",
      message: `unsupported P1-D report schema version: ${String(schemaVersion)}`,
      expected: P1D_REPORT_SCHEMA_VERSION,
      evidence: { actual: schemaVersion },
    });
  }

  const tierOk = evaluateTierGateReport(raw.tier, findings, tierSnapshot);
  const coverageOk = evaluateCoverageGateReport(
    raw.coverage,
    findings,
    coverageEvidence
  );
  const periodicOk = evaluatePeriodicGateReport(
    raw.periodic,
    findings,
    periodicSnapshot
  );

  return {
    ok: schemaOk && tierOk && coverageOk && periodicOk && findings.length === 0,
    schemaVersion: P1D_REPORT_SCHEMA_VERSION,
    gates: {
      tier: tierOk,
      coverage: coverageOk,
      periodic: periodicOk,
    },
    findings,
  };
}
