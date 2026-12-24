/* oxlint-disable landmines/no-explicit-return-types, anti-slop/require-safety-comment-for-type-assertion, jsdoc-js/require-jsdoc -- evidence verifier parses untrusted manifests and stage payloads at one boundary and pins explicit contracts */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { JsonSerializable } from "@cj/engine/hash.js";

import { normalizeRepoRelativePath } from "./config.js";
import {
  collectGit,
  collectWorktree,
  evaluateWorktreeRevalidation,
  WORKTREE_DIGEST_VERSION,
} from "./harness/environment.js";
import type {
  EnvironmentGit,
  EnvironmentWorktree,
  VvEnvironment,
} from "./harness/environment.js";
import { hashJson, sha256 } from "./harness/stable.js";
import { REQUIRED_UPSTREAM, STAGE_ORDER, stageFile } from "./stage-order.js";
import type { StageName } from "./stage-order.js";
import type {
  ArtifactEvidence as BaseArtifactEvidence,
  JsonValue,
  LaneResult,
  RunManifest,
  StageArtifact as BaseStageArtifact,
  StageSummary as BaseStageSummary,
  LaneSummary as BaseLaneSummary,
} from "./stages/helpers.js";

/** 证据 schema 版本；字段结构变化时递增。 */
export const EVIDENCE_SCHEMA_VERSION = 1;
const MANIFEST_FILE = "run-manifest.json";
const SUMMARY_FILE = "summary.md";
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const STAGE_EVIDENCE_KEYS = new Set([
  "schemaVersion",
  "stage",
  "payloadHash",
  "chainHash",
  "artifact",
  "writtenAt",
  "worktreeDigestVersion",
]);

/** 未签名 SHA-256 证据链的能力边界说明；写入报告元数据与代码注释。 */
export const EVIDENCE_INTEGRITY_NOTICE =
  "The unsigned SHA-256 chain detects internal inconsistency and partial tampering only. " +
  "It does not defend against an attacker who can rewrite every file and recompute every hash. " +
  "Authenticity requires signatures or external provenance.";

/** 验证结果里附带的完整性元数据。 */
export const EVIDENCE_INTEGRITY_METADATA = {
  algorithm: "sha256-chain",
  signed: false,
  consistencyOnly: true,
  authenticity: "none",
  notice: EVIDENCE_INTEGRITY_NOTICE,
} as const;

/** 单个阶段产物上的证据信封。 */
export interface StageEvidence {
  schemaVersion: number;
  stage: string;
  payloadHash: string;
  chainHash: string;
  artifact: string;
  writtenAt: string;
  worktreeDigestVersion?: string;
}

/** 证据链中的一步。 */
export interface EvidenceChainStep {
  stage: string;
  payloadHash: string;
  chainHash: string;
}

/** 链式哈希计算结果。 */
export interface EvidenceChain {
  genesis?: string | null;
  chainHash?: string;
  steps?: readonly EvidenceChainStep[];
}

/** lane 分类计数（summary.totals / check / test / validate）。 */
export interface LaneCounts {
  total?: number;
  passed?: number;
  failed?: number;
  skipped?: number;
  missing?: number;
}

/** 残留特征在变换前后的计数。 */
export interface FeatureReduction {
  before?: number;
  after?: number;
  reductionRate?: number | null;
}

/** report 额外读取的 lane 汇总字段。 */
export type ArtifactLaneSummary = BaseLaneSummary & {
  totals?: LaneCounts;
  check?: LaneCounts;
  test?: LaneCounts;
  validate?: LaneCounts;
};

/** 阶段 summary；在阶段公共字段之上补充报告展示所需的指标。 */
export type ArtifactSummary = BaseStageSummary & {
  pending?: number;
  waived?: number;
  transformed?: number;
  baseline?: { drift?: number };
  durationMs?: number | null;
  bytes?: { deltaPercent?: number };
  timings?: { p95Ms?: number };
  residue?: { reductionRate?: number | string | null };
  features?: Record<string, FeatureReduction>;
  lanes?: ArtifactLaneSummary;
  checks?: ArtifactLaneSummary;
  validations?: ArtifactLaneSummary;
};

/** lane / check 记录；补充 confirm 使用的 name / detail 字段。 */
export type ArtifactCheck = LaneResult & {
  name?: string;
  detail?: JsonValue | undefined;
};

/** verify 阶段逐 case 的结果。 */
export interface ArtifactCase {
  id?: string;
  status?: string;
  inputHash?: string | null;
  outputHash?: string | null;
  durationMs?: number;
  checks?: readonly ArtifactCheck[];
}

/** 报告中的 finding。 */
export interface ArtifactFinding {
  severity?: string;
  caseId?: string;
  code?: string;
  message?: string;
}

/** evaluate 阶段的阈值结果。 */
export interface ArtifactThreshold {
  id?: string;
  actual?: JsonSerializable | undefined;
  comparator?: string;
  limit?: JsonSerializable | undefined;
  status?: string;
}

/** confirm 阶段的需求追溯条目。 */
export interface ArtifactRequirement {
  id?: string;
  text?: string;
  status?: string;
  evidence?: JsonSerializable | undefined;
}

/** 验收豁免。 */
export interface ArtifactWaiver {
  reason?: string;
  expires?: string;
}

/** 验收准则条目。 */
export interface ArtifactCriterion {
  id?: string;
  status?: string;
  detail?: JsonSerializable | undefined;
  waiver?: ArtifactWaiver;
}

/** 外部证据文件中的失败测试记录。 */
export interface FailedTestRecord {
  file?: string | null;
  title?: string | null;
  message?: string | null;
}

/** 一个阶段的产物：阶段公共模型 + 报告展示所需的额外字段。 */
export type StageArtifact = BaseStageArtifact & {
  durationMs?: number | null;
  verdict?: string | null;
  thresholds?: readonly ArtifactThreshold[];
  criteria?: readonly ArtifactCriterion[];
  failedTests?: readonly FailedTestRecord[];
  summary?: ArtifactSummary;
  checks?: readonly ArtifactCheck[];
  stage?: string;
  label?: string;
  startedAt?: string;
  strict?: boolean;
  error?: { name?: string; message?: string; stack?: string | null } | null;
};

/** 一次运行中按阶段索引的产物集合（缺失阶段不出现）。 */
export interface ArtifactMap {
  detect?: StageArtifact;
  test?: StageArtifact;
  verify?: StageArtifact;
  evaluate?: StageArtifact;
  confirm?: StageArtifact;
  accept?: StageArtifact;
  [stage: string]: StageArtifact | undefined;
}

/** manifest 中逐 case 的绑定信息。 */
export interface ManifestCase {
  id: string;
  kind: string;
  inputHash: string;
  optionsHash: string;
  capabilities: Record<string, JsonSerializable | undefined>;
}

/** manifest 中记录的运行选项。 */
export interface ManifestOptions {
  updateBaseline?: boolean;
  baseline?: string | null;
  approver?: string | null;
  note?: string | null;
}

/** 运行清单：语料 / 配置 / 环境 / 每个 case 输入的绑定信息。 */
export interface EvidenceManifest {
  schemaVersion?: number;
  runId?: string;
  command?: string;
  stages?: readonly string[];
  startedAt?: string;
  writtenAt?: string;
  cwd?: string;
  configHash?: string;
  corpusHash?: string;
  contentHash?: string | null;
  strict?: boolean;
  options?: ManifestOptions;
  environment?: VvEnvironment;
  cases?: readonly ManifestCase[];
}

/** 证据写入器的构造参数。 */
export interface EvidenceWriterOptions {
  outDir: string;
  configHash: string;
  corpusHash: string;
}

/** 证据写入器；每次只追加当前阶段并更新链式哈希。 */
export interface EvidenceWriter {
  outDir: string;
  readonly chainHash: string;
  readonly artifacts: readonly StageName[];
  writeManifest: (manifest: EvidenceManifest) => void;
  writeStage: (
    stage: StageName,
    result: StageArtifact
  ) => { result: StageArtifact; chainHash: string };
  writeSummary: (markdown: string) => string;
  writeText: (name: string, contents: string) => string;
}

/** 证据链起点：绑定配置、语料与运行清单摘要，防止拼接或替换 manifest。 */
export function genesisHash({
  configHash,
  corpusHash,
  manifest,
  manifestDigest: digest,
}: {
  configHash: string;
  corpusHash: string;
  manifest?: ManifestLike | null;
  manifestDigest?: string | null;
}) {
  const manifestHash =
    digest ?? (manifest ? computeManifestDigest(manifest) : null);

  return sha256(
    manifestHash
      ? `cj-vv/v1:${configHash}:${corpusHash}:${manifestHash}`
      : `cj-vv/v1:${configHash}:${corpusHash}`
  );
}

/** 运行清单的规范化摘要；进入 genesis 以把 manifest.json 纳入证据链。 */
export function computeManifestDigest(manifest: ManifestLike) {
  return hashJson(manifest);
}

/** 读取需要在工作树绑定中排除的 baseline 路径（仅 --update-baseline 运行）。 */
export function manifestBaselinePath(
  manifest: ManifestLike | null | undefined
) {
  if (!manifest) {
    return null;
  }

  const options: ManifestField | undefined = Reflect.get(manifest, "options");

  if (!isRecord(options) || options.updateBaseline !== true) {
    return null;
  }

  const baseline = options.baseline;

  return typeof baseline === "string" && baseline !== "" ? baseline : null;
}

type ManifestLike = EvidenceManifest | RunManifest;

interface ManifestBindingView {
  configHash?: string;
  corpusHash?: string;
  contentHash?: string | null;
  environment?: {
    git?: {
      available?: boolean;
      commit?: string | null;
      dirty?: boolean | null;
      reason?: string | null;
    };
    worktree?: {
      available?: boolean;
      hash?: string | null;
      files?: number | null;
      reason?: string | null;
    };
  };
}

/** 校验 manifest 文档的 schema 与必需绑定字段，畸形即拒绝。 */
export function validateManifestDocument(
  value: ManifestField | null | undefined,
  file = MANIFEST_FILE
) {
  if (!isRecord(value)) {
    throw new Error(`Cannot read evidence ${file}: expected a JSON object`);
  }

  if (value.schemaVersion !== 1) {
    invalidManifest(file, "schemaVersion must be 1");
  }

  requireNonEmptyString(value, "runId", file);
  requireNonEmptyString(value, "command", file);
  requireNonEmptyString(value, "cwd", file);
  requireTimestamp(value, "startedAt", file);
  requireTimestamp(value, "writtenAt", file);
  requireHash(value, "configHash", file);
  requireHash(value, "corpusHash", file);
  requireHash(value, "contentHash", file);

  if (typeof value.strict !== "boolean") {
    invalidManifest(file, "strict must be a boolean");
  }

  validateManifestStages(value.stages, file);
  validateManifestOptions(value.options, file);
  validateManifestEnvironment(value.environment, value.contentHash, file);
  validateManifestCases(value.cases, file);

  // SAFETY: every required field and type was validated above before returning.
  return value as EvidenceManifest;
}

// oxlint-disable-next-line landmines/no-explicit-return-types -- throwing validator must narrow control flow
function invalidManifest(file: string, reason: string): never {
  throw new Error(`Invalid manifest ${file}: ${reason}`);
}

/** 校验阶段列表的唯一顺序；允许独立运行省略中间阶段。 */
export function assertStageOrder(stages: readonly string[], file = "stages") {
  if (
    stages.length === 0 ||
    !stages.every(
      (stage) =>
        typeof stage === "string" &&
        STAGE_ORDER.some((entry) => entry === stage)
    ) ||
    new Set(stages).size !== stages.length
  ) {
    throw new Error(`${file} must be a non-empty unique list of known stages`);
  }

  let previous = -1;

  for (const stage of stages) {
    // SAFETY: the preceding validation accepts only entries from STAGE_ORDER.
    const index = STAGE_ORDER.indexOf(stage as StageName);

    if (index <= previous) {
      throw new Error(`${file} must follow STAGE_ORDER`);
    }

    previous = index;
  }
}

/** manifest 阶段必须保持唯一顺序；具体上游由运行配置 / 阶段语义校验。 */
export function assertManifestStageOrder(
  stages: readonly string[],
  file = "stages",
  requiredUpstream: readonly string[] = []
) {
  assertStageOrder(stages, file);

  if (stages.includes("confirm")) {
    for (const stage of requiredUpstream) {
      if (!stages.includes(stage)) {
        throw new Error(
          `${file} must include required upstream stage ${stage}`
        );
      }
    }
  }
}

function validateManifestStages(
  stages: ManifestField | undefined,
  file: string
) {
  if (!Array.isArray(stages)) {
    invalidManifest(
      file,
      "stages must be a non-empty unique list of known stages"
    );
  }

  try {
    // SAFETY: Array.isArray above narrows manifest stages to a mutable array;
    // assertManifestStageOrder only reads its string entries.
    assertManifestStageOrder(stages as string[], file);
  } catch (error) {
    invalidManifest(
      file,
      error instanceof Error ? error.message : String(error)
    );
  }
}

function validateManifestOptions(
  options: ManifestField | undefined,
  file: string
) {
  if (!isRecord(options)) {
    invalidManifest(file, "options must be an object");
  }

  if (typeof options.updateBaseline !== "boolean") {
    invalidManifest(file, "options.updateBaseline must be a boolean");
  }

  for (const key of ["baseline", "approver", "note"]) {
    const value = options[key];

    if (value !== null && typeof value !== "string") {
      invalidManifest(file, `options.${key} must be a string or null`);
    }
  }
}

function validateManifestEnvironment(
  environment: ManifestField | undefined,
  contentHash: ManifestField | undefined,
  file: string
) {
  if (!isRecord(environment)) {
    invalidManifest(file, "environment must be an object");
  }

  for (const key of ["node", "platform", "arch"]) {
    if (typeof environment[key] !== "string") {
      invalidManifest(file, `environment.${key} must be a string`);
    }
  }

  if (
    environment.timezone !== null &&
    typeof environment.timezone !== "string"
  ) {
    invalidManifest(file, "environment.timezone must be a string or null");
  }

  const packageInfo = environment.package;

  if (!isRecord(packageInfo)) {
    invalidManifest(file, "environment.package must be an object");
  }

  for (const key of ["name", "version"]) {
    const value = packageInfo[key];

    if (value !== null && typeof value !== "string") {
      invalidManifest(
        file,
        `environment.package.${key} must be a string or null`
      );
    }
  }

  if (!isRecord(environment.toolVersions)) {
    invalidManifest(file, "environment.toolVersions must be an object");
  }

  validateManifestGit(environment.git, file);
  validateManifestWorktree(environment.worktree, contentHash, file);
}

function validateManifestGit(git: ManifestField | undefined, file: string) {
  if (!isRecord(git)) {
    invalidManifest(file, "environment.git must be an object");
  }

  if (git.available !== true) {
    invalidManifest(file, "environment.git must be available");
  }

  if (typeof git.commit !== "string" || git.commit === "") {
    invalidManifest(file, "environment.git.commit must be a non-empty string");
  }

  if (git.branch !== null && typeof git.branch !== "string") {
    invalidManifest(file, "environment.git.branch must be a string or null");
  }

  if (git.dirty !== null && typeof git.dirty !== "boolean") {
    invalidManifest(file, "environment.git.dirty must be a boolean or null");
  }

  if (git.reason != null && typeof git.reason !== "string") {
    invalidManifest(file, "environment.git.reason must be a string or null");
  }
}

function validateManifestWorktree(
  worktree: ManifestField | undefined,
  contentHash: ManifestField | undefined,
  file: string
) {
  if (!isRecord(worktree)) {
    invalidManifest(file, "environment.worktree must be an object");
  }

  if (worktree.available !== true) {
    invalidManifest(file, "environment.worktree must be available");
  }

  requireHash(worktree, "hash", file);

  if (worktree.hash !== contentHash) {
    invalidManifest(file, "environment.worktree.hash must match contentHash");
  }

  if (
    typeof worktree.files !== "number" ||
    !Number.isInteger(worktree.files) ||
    worktree.files < 0
  ) {
    invalidManifest(
      file,
      "environment.worktree.files must be a non-negative integer"
    );
  }

  if (worktree.reason != null && typeof worktree.reason !== "string") {
    invalidManifest(
      file,
      "environment.worktree.reason must be a string or null"
    );
  }

  if (worktree.issues !== undefined && !Array.isArray(worktree.issues)) {
    invalidManifest(file, "environment.worktree.issues must be an array");
  }
}

function validateManifestCases(cases: ManifestField | undefined, file: string) {
  if (!Array.isArray(cases)) {
    invalidManifest(file, "cases must be an array");
  }

  const ids = new Set<string>();

  for (const [index, entry] of cases.entries()) {
    if (!isRecord(entry)) {
      invalidManifest(file, `cases[${index}] must be an object`);
    }

    const prefix = `cases[${index}].`;

    requireNonEmptyString(entry, "id", file, prefix);
    const id = entry.id;

    if (typeof id !== "string") {
      invalidManifest(file, `${prefix}id must be a non-empty string`);
    }

    if (ids.has(id)) {
      invalidManifest(file, `${prefix}id must be unique`);
    }

    ids.add(id);
    requireNonEmptyString(entry, "kind", file, prefix);
    requireHash(entry, "inputHash", file, prefix);
    requireHash(entry, "optionsHash", file, prefix);

    if (!isRecord(entry.capabilities)) {
      invalidManifest(file, `cases[${index}].capabilities must be an object`);
    }
  }
}

function requireNonEmptyString(
  record: ManifestObject,
  key: string,
  file: string,
  prefix = ""
) {
  const value = record[key];

  if (typeof value !== "string" || value.trim() === "") {
    invalidManifest(file, `${prefix}${key} must be a non-empty string`);
  }
}

function requireHash(
  record: ManifestObject,
  key: string,
  file: string,
  prefix = ""
) {
  const value = record[key];

  if (!isSha256Hex(value)) {
    invalidManifest(file, `${prefix}${key} must be a sha256 hex digest`);
  }
}

/** 严格校验小写 SHA-256 十六进制摘要。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- validation accepts untrusted evidence fields
export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_PATTERN.test(value);
}

function requireTimestamp(record: ManifestObject, key: string, file: string) {
  const value = record[key];

  if (
    typeof value !== "string" ||
    !ISO_TIMESTAMP_PATTERN.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    invalidManifest(file, `${key} must be an ISO timestamp`);
  }
}

type ManifestField =
  | string
  | number
  | boolean
  | null
  | ManifestField[]
  | ManifestObject;

interface ManifestObject {
  [key: string]: ManifestField;
}

// oxlint-disable-next-line landmines/no-explicit-return-types -- type predicate requires an explicit signature
function isRecord(
  value: ManifestField | null | undefined
): value is ManifestObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 在确认 / 验收时实时采集 git 与工作树绑定环境，不信任运行前快照。 */
export function collectBindingEnvironment(
  cwd: string,
  baselinePath?: string | null
) {
  const normalized =
    typeof baselinePath === "string" && baselinePath !== ""
      ? normalizeRepoRelativePath(baselinePath)
      : null;

  return {
    git: collectGit(cwd),
    worktree:
      normalized === null
        ? collectWorktree(cwd)
        : collectWorktree(cwd, normalized),
  };
}

/** 评估 manifest 的 git 绑定；缺少或不一致均失败关闭。 */
export function evaluateGitBinding(
  manifest: ManifestBindingView | null | undefined,
  currentGit: EnvironmentGit | undefined
) {
  const issues: JsonValue[] = [];

  if (!manifest) {
    const evaluation: BindingEvaluation = {
      ok: false,
      issues: [{ stage: "manifest", field: "present", expected: true }],
      detail: { reason: "manifest missing" },
    };

    return evaluation;
  }

  const recorded = manifest.environment?.git;
  const recordedCommit =
    recorded?.available === true &&
    typeof recorded.commit === "string" &&
    recorded.commit !== ""
      ? recorded.commit
      : null;

  if (!recorded || recordedCommit === null) {
    issues.push({
      stage: "manifest",
      field: "git",
      expected: true,
      actual: null,
      code: "missing-git",
      reason: recorded?.reason ?? "manifest has no available git commit",
    });
  }

  const currentCommit =
    currentGit?.available === true &&
    typeof currentGit.commit === "string" &&
    currentGit.commit !== ""
      ? currentGit.commit
      : null;

  if (currentCommit === null) {
    issues.push({
      stage: "current",
      field: "gitCommit",
      expected: recordedCommit,
      actual: null,
      code: "current-git-unavailable",
      reason: currentGit?.reason ?? "git metadata unavailable now",
    });
  } else if (recordedCommit !== null && recordedCommit !== currentCommit) {
    issues.push({
      stage: "manifest",
      field: "gitCommit",
      expected: recordedCommit,
      actual: currentCommit,
      code: "git-commit-mismatch",
    });
  }

  const ok = issues.length === 0;
  const evaluation: BindingEvaluation = {
    ok,
    issues,
    detail: ok
      ? { commit: currentCommit, dirty: currentGit?.dirty ?? null }
      : {
          expected: recordedCommit,
          actual: currentCommit,
          failures: issues,
        },
  };

  return evaluation;
}

/** 评估 manifest 的工作树内容绑定；缺少或不一致均失败关闭。 */
export function evaluateWorktreeBinding(
  manifest: ManifestBindingView | null | undefined,
  currentWorktree: EnvironmentWorktree | undefined
) {
  const issues: JsonValue[] = [];

  if (!manifest) {
    const evaluation: BindingEvaluation = {
      ok: false,
      issues: [{ stage: "manifest", field: "present", expected: true }],
      detail: { reason: "manifest missing" },
    };

    return evaluation;
  }

  const contentHash =
    typeof manifest.contentHash === "string" && manifest.contentHash !== ""
      ? manifest.contentHash
      : null;
  const recordedWorktree = manifest.environment?.worktree;
  const worktreeHash =
    recordedWorktree?.available === true &&
    typeof recordedWorktree.hash === "string" &&
    recordedWorktree.hash !== ""
      ? recordedWorktree.hash
      : null;

  if (contentHash === null) {
    issues.push({
      stage: "manifest",
      field: "contentHash",
      expected: true,
      actual: null,
      code: "missing-content-hash",
    });
  }

  if (worktreeHash === null) {
    issues.push({
      stage: "manifest",
      field: "worktree",
      expected: true,
      actual: null,
      code: "missing-worktree",
      reason: recordedWorktree?.reason ?? "manifest has no worktree hash",
    });
  }

  if (
    contentHash !== null &&
    worktreeHash !== null &&
    contentHash !== worktreeHash
  ) {
    issues.push({
      stage: "manifest",
      field: "contentHash",
      expected: worktreeHash,
      actual: contentHash,
      code: "content-hash-mismatch",
    });
  }

  const recordedHash = contentHash ?? worktreeHash;
  const currentHash =
    currentWorktree?.available === true &&
    typeof currentWorktree.hash === "string" &&
    currentWorktree.hash !== ""
      ? currentWorktree.hash
      : null;

  if (currentHash === null) {
    issues.push({
      stage: "current",
      field: "contentHash",
      expected: recordedHash,
      actual: null,
      code: "current-worktree-unavailable",
      reason: currentWorktree?.reason ?? "worktree metadata unavailable now",
    });
  } else if (recordedHash !== null && recordedHash !== currentHash) {
    issues.push({
      stage: "manifest",
      field: "contentHash",
      expected: recordedHash,
      actual: currentHash,
      code: "content-hash-mismatch",
    });
  }

  const ok = issues.length === 0;
  const evaluation: BindingEvaluation = {
    ok,
    issues,
    detail: ok
      ? {
          hash: recordedHash,
          files: currentWorktree?.files ?? recordedWorktree?.files ?? null,
        }
      : {
          expected: recordedHash,
          actual: currentHash,
          files: currentWorktree?.files ?? null,
          failures: issues,
        },
  };

  return evaluation;
}

/** manifest 绑定失败列表的公共形状。 */
interface BindingEvaluation {
  ok: boolean;
  issues: JsonValue[];
  detail: JsonValue;
}

/** manifest 的配置 / 语料绑定失败项。 */
export function manifestConfigBindingIssues(
  manifest: ManifestBindingView,
  configHash: string,
  corpusHash: string
) {
  const failures: JsonValue[] = [];

  if (manifest.configHash !== configHash) {
    failures.push({
      stage: "manifest",
      field: "configHash",
      expected: configHash,
      actual: manifest.configHash ?? null,
    });
  }

  if (manifest.corpusHash !== corpusHash) {
    failures.push({
      stage: "manifest",
      field: "corpusHash",
      expected: corpusHash,
      actual: manifest.corpusHash ?? null,
    });
  }

  return failures;
}

function refreshManifestBaseline(manifest: EvidenceManifest) {
  const baseline = manifestBaselinePath(manifest);

  if (baseline === null || !manifest.environment) {
    return;
  }

  const normalized = normalizeRepoRelativePath(baseline);

  if (normalized === null || typeof manifest.cwd !== "string") {
    return;
  }

  const worktree = collectWorktree(manifest.cwd, normalized);

  if (!worktree.available || worktree.hash === null) {
    return;
  }

  manifest.contentHash = worktree.hash;
  manifest.environment = { ...manifest.environment, worktree };
}

/** 计算阶段产物的 payload hash（排除 evidence 自身，避免自引用）。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- stage results are open evidence payloads by design
export function computePayloadHash(result: unknown) {
  if (!result || typeof result !== "object") {
    return hashJson(result ?? null);
  }

  const entries: [string, JsonSerializable | undefined][] = [];

  for (const key of Object.keys(result)) {
    if (key === "evidence") {
      continue;
    }

    entries.push([key, Reflect.get(result, key)]);
  }

  // 用 Object.fromEntries 保留 "__proto__" 等自有键，避免赋值语法改写原型
  // 导致该字段不进入 payload hash。
  return hashJson(Object.fromEntries(entries));
}

/**
 * 按阶段顺序重算链式哈希。
 *
 * chainHash = sha256(previousChain + ":" + payloadHash)
 * 任何字段被篡改、阶段缺失或顺序变化都会导致重算结果与记录值不一致。
 */
export function computeChain(
  artifacts: ArtifactMap,
  {
    genesis,
    order = STAGE_ORDER,
  }: { genesis: string; order?: readonly StageName[] }
) {
  let chain = genesis;
  const steps: EvidenceChainStep[] = [];

  for (const stage of order) {
    const artifact = artifacts[stage];

    if (!artifact) {
      continue;
    }

    if (
      artifact.evidence !== undefined &&
      !isValidStageEvidence(artifact, stage)
    ) {
      // Invalid envelopes are omitted so confirm / accept cannot reproduce a
      // chain that matches forged metadata; their existing checks report fail.
      continue;
    }

    const payloadHash = computePayloadHash(artifact);
    chain = sha256(`${chain}:${payloadHash}`);
    steps.push({ stage, payloadHash, chainHash: chain });
  }

  return { genesis, chainHash: chain, steps };
}

/** 读取 manifest 记录的工作树摘要版本；旧版 manifest 返回 null。 */
export function manifestWorktreeDigestVersion(
  manifest: ManifestLike | null | undefined
) {
  const version = manifest?.environment?.worktree?.digestVersion;

  return typeof version === "string" && version !== "" ? version : null;
}

/**
 * 阶段产物必须绑定当前工作树摘要版本，禁止把旧版摘要生成的阶段产物
 * 拼接进新 manifest 的证据链。
 */
export function artifactWorktreeDigestIssues(
  artifacts: ArtifactMap,
  stages: readonly StageName[] = STAGE_ORDER
) {
  const issues: JsonValue[] = [];

  for (const stage of stages) {
    const artifact = artifacts[stage];

    if (!artifact?.evidence) {
      continue;
    }

    const actual = artifact.evidence.worktreeDigestVersion ?? null;

    if (actual !== WORKTREE_DIGEST_VERSION) {
      issues.push({
        stage,
        field: "worktreeDigestVersion",
        expected: WORKTREE_DIGEST_VERSION,
        actual,
        code: "worktree-digest-version-mismatch",
      });
    }
  }

  return issues;
}

/** manifest 与既有阶段产物必须属于同一工作树摘要版本。 */
export function worktreeDigestBindingIssues(
  manifest: ManifestLike | null | undefined,
  artifacts: ArtifactMap
) {
  const issues = artifactWorktreeDigestIssues(artifacts);

  if (manifest) {
    const actual = manifestWorktreeDigestVersion(manifest);

    if (actual !== WORKTREE_DIGEST_VERSION) {
      issues.push({
        stage: "manifest",
        field: "worktreeDigestVersion",
        expected: WORKTREE_DIGEST_VERSION,
        actual,
        code: "worktree-digest-version-mismatch",
      });
    }
  }

  return issues;
}

/**
 * 在修改或重绑 manifest 前，校验全部既有阶段产物的信封 / payload / chain
 * 是否匹配当前 manifest 的链；任何无效或无法入链的产物都会阻止重绑。
 */
export function existingEvidenceChainIssues(
  artifacts: ArtifactMap,
  manifest: ManifestLike,
  configHash: string,
  corpusHash: string
) {
  const genesis = genesisHash({ configHash, corpusHash, manifest });
  let chain = genesis;
  const issues: JsonValue[] = [];

  for (const stage of STAGE_ORDER) {
    const artifact = artifacts[stage];

    if (!artifact) {
      continue;
    }

    const payloadHash = computePayloadHash(artifact);

    if (artifact.evidence === undefined) {
      chain = sha256(`${chain}:${payloadHash}`);
      issues.push({
        stage,
        field: "evidence",
        expected: true,
        actual: null,
        code: "missing-stage-evidence",
      });
      continue;
    }

    if (artifact.evidence === null) {
      issues.push({
        stage,
        field: "evidence",
        expected: true,
        actual: null,
        code: "missing-stage-evidence",
      });
      continue;
    }

    try {
      validateStageEvidence(artifact, stage, stageFile(stage), {
        checkPayload: false,
      });
    } catch (error) {
      issues.push({
        stage,
        field: "evidence",
        expected: "valid-stage-evidence",
        actual: error instanceof Error ? error.message : "invalid",
        code: "invalid-stage-evidence",
      });
      continue;
    }

    if (artifact.evidence.payloadHash !== payloadHash) {
      issues.push({
        stage,
        field: "payloadHash",
        expected: payloadHash,
        actual: artifact.evidence.payloadHash ?? null,
        code: "payload-hash-mismatch",
      });
    }

    chain = sha256(`${chain}:${payloadHash}`);

    if (artifact.evidence.chainHash !== chain) {
      issues.push({
        stage,
        field: "chainHash",
        expected: chain,
        actual: artifact.evidence.chainHash ?? null,
        code: "chain-hash-mismatch",
      });
    }
  }

  return issues;
}

/** 新运行与重跑共用同一证据信封；落盘成功后调用方才能更新链。 */
export function persistStage(
  outDir: string,
  stage: StageName,
  result: StageArtifact,
  previous: string,
  options: { worktreeDigestVersion?: string | null } = {}
) {
  const payloadHash = computePayloadHash(result);
  const nextChain = sha256(`${previous}:${payloadHash}`);
  const worktreeDigestVersion = options.worktreeDigestVersion;

  const finalResult: StageArtifact = {
    ...result,
    evidence: {
      schemaVersion: EVIDENCE_SCHEMA_VERSION,
      stage,
      payloadHash,
      chainHash: nextChain,
      artifact: stageFile(stage),
      writtenAt: new Date().toISOString(),
      ...(typeof worktreeDigestVersion === "string" &&
      worktreeDigestVersion !== ""
        ? { worktreeDigestVersion }
        : {}),
    } satisfies BaseArtifactEvidence,
  };

  writeJsonAtomic(path.join(outDir, stageFile(stage)), finalResult);
  return { result: finalResult, chainHash: nextChain };
}

/**
 * 证据写入器。每次只追加当前阶段，并把链式哈希写入 artifact.evidence。
 */
export function createEvidenceWriter({
  outDir,
  configHash,
  corpusHash,
}: EvidenceWriterOptions) {
  fs.mkdirSync(outDir, { recursive: true });

  let chain = genesisHash({ configHash, corpusHash });
  let manifestHash: string | null = null;
  let manifestStages: readonly string[] | null = null;
  let worktreeDigestVersion: string | null = null;
  const artifacts: StageName[] = [];

  const writer: EvidenceWriter = {
    outDir,

    get chainHash() {
      return chain;
    },

    get artifacts() {
      return [...artifacts];
    },

    writeManifest(manifest) {
      if (artifacts.length > 0) {
        throw new Error(
          "Cannot rewrite run-manifest.json after stage evidence was written"
        );
      }

      if (!Array.isArray(manifest.stages)) {
        throw new Error("run-manifest.json stages are required");
      }

      assertManifestStageOrder(manifest.stages, MANIFEST_FILE);
      manifestStages = [...manifest.stages];

      const next = { ...manifest, writtenAt: new Date().toISOString() };
      refreshManifestBaseline(next);
      worktreeDigestVersion =
        manifestWorktreeDigestVersion(next) ?? WORKTREE_DIGEST_VERSION;
      const nextManifestHash = computeManifestDigest(next);
      const nextChain = genesisHash({
        configHash,
        corpusHash,
        manifestDigest: nextManifestHash,
      });
      writeJsonAtomic(path.join(outDir, MANIFEST_FILE), next);
      Object.assign(manifest, next);
      manifestHash = nextManifestHash;
      chain = nextChain;
    },

    writeStage(stage, result) {
      if (!STAGE_ORDER.includes(stage)) {
        throw new Error(`Unknown V&V stage: ${String(stage)}`);
      }

      if (manifestHash === null) {
        throw new Error(
          "run-manifest.json must be written before stage evidence"
        );
      }

      const expected = manifestStages?.[artifacts.length];

      if (expected !== stage) {
        throw new Error(
          `Stage ${stage} is out of order; expected ${expected ?? "no further stage"}`
        );
      }

      const saved = persistStage(outDir, stage, result, chain, {
        worktreeDigestVersion,
      });
      chain = saved.chainHash;
      artifacts.push(stage);

      return saved;
    },

    writeSummary(markdown) {
      const file = path.join(outDir, SUMMARY_FILE);

      writeTextAtomic(file, markdown);

      return file;
    },

    writeText(name, contents) {
      const target = resolveEvidenceFile(outDir, name);

      writeTextAtomic(target, contents);

      return target;
    },
  };

  return writer;
}

/** 阶段证据信封必须完整、属于当前文件，并使用当前 schema。 */
export function validateStageEvidence(
  value: unknown,
  stage: StageName,
  file = stageFile(stage),
  options: { checkPayload?: boolean } = {}
): asserts value is StageArtifact {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Cannot read evidence ${file}: expected a JSON object`);
  }

  const evidence = Reflect.get(value, "evidence");

  if (
    typeof evidence !== "object" ||
    evidence === null ||
    Array.isArray(evidence)
  ) {
    invalidStageEvidence(file, "evidence must be an object");
  }

  for (const key of Object.keys(evidence)) {
    if (!STAGE_EVIDENCE_KEYS.has(key)) {
      invalidStageEvidence(file, `evidence has unknown field: ${key}`);
    }
  }

  if (Reflect.get(evidence, "schemaVersion") !== EVIDENCE_SCHEMA_VERSION) {
    invalidStageEvidence(file, "evidence.schemaVersion must be 1");
  }

  if (Reflect.get(evidence, "stage") !== stage) {
    invalidStageEvidence(file, `evidence.stage must be ${stage}`);
  }

  if (Reflect.get(evidence, "artifact") !== stageFile(stage)) {
    invalidStageEvidence(file, `evidence.artifact must be ${stageFile(stage)}`);
  }

  for (const key of ["payloadHash", "chainHash"]) {
    const digest = Reflect.get(evidence, key);

    if (!isSha256Hex(digest)) {
      invalidStageEvidence(file, `evidence.${key} must be a sha256 hex digest`);
    }
  }

  const writtenAt = Reflect.get(evidence, "writtenAt");

  if (
    typeof writtenAt !== "string" ||
    !ISO_TIMESTAMP_PATTERN.test(writtenAt) ||
    !Number.isFinite(Date.parse(writtenAt))
  ) {
    invalidStageEvidence(file, "evidence.writtenAt must be an ISO timestamp");
  }

  const worktreeDigestVersion = Reflect.get(evidence, "worktreeDigestVersion");

  if (
    worktreeDigestVersion !== undefined &&
    (typeof worktreeDigestVersion !== "string" ||
      worktreeDigestVersion.length === 0)
  ) {
    invalidStageEvidence(
      file,
      "evidence.worktreeDigestVersion must be a non-empty string"
    );
  }

  if (options.checkPayload !== false) {
    const payloadHash = computePayloadHash(value);

    if (Reflect.get(evidence, "payloadHash") !== payloadHash) {
      invalidStageEvidence(file, "evidence.payloadHash does not match payload");
    }
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- validation intentionally accepts untrusted evidence
function isValidStageEvidence(value: unknown, stage: StageName) {
  try {
    validateStageEvidence(value, stage);
    return true;
  } catch {
    return false;
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- validation intentionally accepts untrusted evidence
function isValidStageEnvelope(value: unknown, stage: StageName) {
  try {
    validateStageEvidence(value, stage, stageFile(stage), {
      checkPayload: false,
    });
    return true;
  } catch {
    return false;
  }
}

// oxlint-disable-next-line landmines/no-explicit-return-types -- throwing validator narrows the loaded artifact
function invalidStageEvidence(file: string, reason: string): never {
  throw new Error(`Invalid stage evidence ${file}: ${reason}`);
}

/** 证据验证选项；未提供的锚点不做对应绑定比较。 */
export interface EvidenceVerificationOptions {
  configHash?: string;
  corpusHash?: string;
  expectedCwd?: string | null;
  expectedRunId?: string | null;
  requiredStages?: readonly StageName[];
  validateManifestSchema?: boolean;
  checkWorktreeDigest?: boolean | "when-present";
  requireArtifactMeta?: boolean;
  requireDeclaredStages?: boolean;
  requireManifest?: boolean;
  expectedEnvironment?: VvEnvironment | null;
  expectedManifestDigest?: string | null;
  expectedChainHash?: string | null;
}

/** 验证通过后的链信息。 */
export interface VerifiedEvidenceChain {
  genesis: string;
  chainHash: string;
  steps: EvidenceChainStep[];
}

/** 证据验证结果。 */
export interface EvidenceVerificationResult {
  ok: boolean;
  issues: JsonValue[];
  outDir: string;
  artifacts: ArtifactMap;
  manifest: EvidenceManifest | null;
  chain: VerifiedEvidenceChain | null;
  integrity: typeof EVIDENCE_INTEGRITY_METADATA;
}

/** 验证通过后的证据集合。 */
export interface VerifiedEvidence {
  ok: true;
  outDir: string;
  manifest: EvidenceManifest;
  artifacts: ArtifactMap;
  chain: VerifiedEvidenceChain;
  integrity: typeof EVIDENCE_INTEGRITY_METADATA;
}

/** fail-closed 验证失败；携带结构化问题列表供 CLI 生成拒绝结果。 */
export class EvidenceVerificationError extends Error {
  readonly issues: JsonValue[];
  readonly result: EvidenceVerificationResult;

  constructor(result: EvidenceVerificationResult) {
    const codes = result.issues
      .map((issue) =>
        typeof issue === "object" &&
        issue !== null &&
        !Array.isArray(issue) &&
        typeof Reflect.get(issue, "code") === "string"
          ? String(Reflect.get(issue, "code"))
          : typeof issue === "object" &&
              issue !== null &&
              !Array.isArray(issue) &&
              typeof Reflect.get(issue, "stage") === "string"
            ? `${String(Reflect.get(issue, "stage"))}:${String(Reflect.get(issue, "field") ?? "issue")}`
            : "invalid-evidence"
      )
      .join(", ");

    super(
      `Evidence verification failed for ${result.outDir}: ${codes || "unknown issue"}`
    );
    this.name = "EvidenceVerificationError";
    this.issues = result.issues;
    this.result = result;
  }
}

/**
 * 只解析并做信封结构校验，不验证 payload / chain。
 * 独立消费者必须在展示或决策前调用 verifyEvidenceDir（或等价验证）。
 */
export function loadUntrustedArtifacts(outDir: string): ArtifactMap {
  const root = resolveEvidenceRoot(outDir);
  const artifacts: ArtifactMap = {};

  for (const stage of STAGE_ORDER) {
    const file = path.join(root, stageFile(stage));
    const entry = safeLstat(file);

    if (entry === null) {
      continue;
    }

    assertSafeEvidencePath(root, file, stageFile(stage));
    const parsed = readJsonFileStable<unknown>(file);

    validateStageEvidence(parsed, stage, file, { checkPayload: false });
    artifacts[stage] = parsed;
  }

  return artifacts;
}

/**
 * 独立的 fail-closed 证据目录验证器。
 *
 * 校验 payload hash、链式 hash、manifest 绑定、工作树摘要版本、
 * 声明阶段完整性、确认链记录与可选外部锚点；任何问题都会抛错。
 */
export function verifyEvidenceDir(
  outDir: string,
  options: EvidenceVerificationOptions = {}
): VerifiedEvidence {
  const result = collectEvidenceVerification(outDir, options);

  if (!result.ok || !result.manifest || !result.chain) {
    throw new EvidenceVerificationError(result);
  }

  return {
    ok: true,
    outDir: result.outDir,
    manifest: result.manifest,
    artifacts: result.artifacts,
    chain: result.chain,
    integrity: result.integrity,
  };
}

/** 不会因完整性 / 绑定问题抛错的验证收集器；结构损坏仍然抛错。 */
export function collectEvidenceVerification(
  outDir: string,
  options: EvidenceVerificationOptions = {}
): EvidenceVerificationResult {
  const root = resolveEvidenceRoot(outDir);
  const artifacts = loadUntrustedArtifacts(root);
  const manifestFile = path.join(root, MANIFEST_FILE);
  const manifestEntry = safeLstat(manifestFile);
  let manifest: EvidenceManifest | null = null;
  let rawManifest: ManifestLike | null = null;

  if (manifestEntry !== null) {
    assertSafeEvidencePath(root, manifestFile, MANIFEST_FILE);
    const parsed = readJsonFileStable<ManifestField>(manifestFile);

    if (options.validateManifestSchema === false) {
      if (!isRecord(parsed)) {
        throw new Error(
          `Cannot read evidence ${manifestFile}: expected a JSON object`
        );
      }

      // SAFETY: legacy callers opted out of full schema validation; chain
      // verification below still reads only configHash / corpusHash / stages
      // through explicit runtime checks.
      rawManifest = parsed as ManifestLike;
      manifest = parsed as EvidenceManifest;
    } else {
      manifest = validateManifestDocument(parsed, manifestFile);
      rawManifest = manifest;
    }
  } else if (options.requireManifest !== false) {
    throw new Error(`run-manifest.json missing in ${outDir}`);
  }

  const issues: JsonValue[] = [];
  const chain = verifyEvidenceChain(rawManifest, artifacts, issues);

  verifyArtifactEntries(artifacts, rawManifest, options, issues);
  verifyWorktreeDigest(options, rawManifest, artifacts, issues);
  verifyDeclaredStages(rawManifest, artifacts, options, issues);
  verifyExpectedBindings(rawManifest, options, issues);
  verifyTrustedAnchors(manifest, chain, options, issues);

  return {
    ok: issues.length === 0,
    issues,
    outDir: root,
    artifacts,
    manifest,
    chain,
    integrity: EVIDENCE_INTEGRITY_METADATA,
  };
}

function verifyEvidenceChain(
  manifest: ManifestLike | null,
  artifacts: ArtifactMap,
  issues: JsonValue[]
) {
  const configHash =
    manifest && typeof manifest.configHash === "string"
      ? manifest.configHash
      : null;
  const corpusHash =
    manifest && typeof manifest.corpusHash === "string"
      ? manifest.corpusHash
      : null;

  if (manifest && configHash !== null && !isSha256Hex(configHash)) {
    issues.push({
      stage: "manifest",
      field: "configHash",
      expected: "sha256",
      actual: configHash,
      code: "invalid-manifest-binding",
    });
  }

  if (manifest && corpusHash !== null && !isSha256Hex(corpusHash)) {
    issues.push({
      stage: "manifest",
      field: "corpusHash",
      expected: "sha256",
      actual: corpusHash,
      code: "invalid-manifest-binding",
    });
  }

  if (!manifest || !isSha256Hex(configHash) || !isSha256Hex(corpusHash)) {
    if (!manifest) {
      issues.push({
        stage: "manifest",
        field: "present",
        expected: true,
        actual: null,
        code: "missing-manifest",
      });
    }

    return null;
  }

  const genesis = genesisHash({ configHash, corpusHash, manifest });
  let current = genesis;
  const steps: EvidenceChainStep[] = [];
  let upstreamChain: {
    genesis: string;
    chainHash: string;
    steps: EvidenceChainStep[];
  } | null = null;

  for (const stage of STAGE_ORDER) {
    if (stage === "confirm") {
      upstreamChain = {
        genesis,
        chainHash: current,
        steps: steps.map((step) => ({ ...step })),
      };
    }

    const artifact = artifacts[stage];

    if (!artifact) {
      continue;
    }

    const payloadHash = computePayloadHash(artifact);

    if (!isValidStageEnvelope(artifact, stage)) {
      issues.push({
        stage,
        field: "evidence",
        expected: "valid-stage-evidence",
        actual: null,
        code: "invalid-stage-evidence",
      });
      continue;
    }

    if (!artifact.evidence) {
      issues.push({
        stage,
        field: "evidence",
        expected: true,
        actual: null,
        code: "missing-stage-evidence",
      });
      continue;
    }

    if (artifact.evidence.payloadHash !== payloadHash) {
      issues.push({
        stage,
        field: "payloadHash",
        expected: payloadHash,
        actual: artifact.evidence.payloadHash ?? null,
        code: "payload-hash-mismatch",
      });
    }

    current = sha256(`${current}:${payloadHash}`);

    if (artifact.evidence.chainHash !== current) {
      issues.push({
        stage,
        field: "chainHash",
        expected: current,
        actual: artifact.evidence.chainHash ?? null,
        code: "chain-hash-mismatch",
      });
    }

    steps.push({ stage, payloadHash, chainHash: current });
  }

  verifyConfirmChainRecord(artifacts, upstreamChain, issues);

  const chain: VerifiedEvidenceChain = {
    genesis,
    chainHash: current,
    steps,
  };

  return chain;
}

function verifyArtifactEntries(
  artifacts: ArtifactMap,
  manifest: ManifestLike | null,
  options: EvidenceVerificationOptions,
  issues: JsonValue[]
) {
  const manifestConfig =
    manifest && typeof manifest.configHash === "string"
      ? manifest.configHash
      : null;
  const manifestCorpus =
    manifest && typeof manifest.corpusHash === "string"
      ? manifest.corpusHash
      : null;

  for (const stage of STAGE_ORDER) {
    const artifact = artifacts[stage];

    if (!artifact) {
      continue;
    }

    if (artifact.stage !== undefined && artifact.stage !== stage) {
      issues.push({
        stage,
        field: "stage",
        expected: stage,
        actual: artifact.stage,
        code: "stage-mismatch",
      });
    }

    if (!artifact.meta) {
      if (options.requireArtifactMeta !== false) {
        issues.push({
          stage,
          field: "meta",
          expected: true,
          actual: null,
          code: "missing-artifact-meta",
        });
      }

      continue;
    }

    if (
      manifestConfig !== null &&
      artifact.meta.configHash !== manifestConfig
    ) {
      issues.push({
        stage,
        field: "meta.configHash",
        expected: manifestConfig,
        actual: artifact.meta.configHash ?? null,
        code: "artifact-binding-mismatch",
      });
    }

    if (
      manifestCorpus !== null &&
      artifact.meta.corpusHash !== manifestCorpus
    ) {
      issues.push({
        stage,
        field: "meta.corpusHash",
        expected: manifestCorpus,
        actual: artifact.meta.corpusHash ?? null,
        code: "artifact-binding-mismatch",
      });
    }
  }
}

function verifyWorktreeDigest(
  options: EvidenceVerificationOptions,
  manifest: ManifestLike | null,
  artifacts: ArtifactMap,
  issues: JsonValue[]
) {
  if (options.checkWorktreeDigest === false) {
    return;
  }

  if (
    options.checkWorktreeDigest === "when-present" &&
    !manifest?.environment?.worktree
  ) {
    return;
  }

  issues.push(...worktreeDigestBindingIssues(manifest, artifacts));
}

function verifyDeclaredStages(
  manifest: ManifestLike | null,
  artifacts: ArtifactMap,
  options: EvidenceVerificationOptions,
  issues: JsonValue[]
) {
  if (options.requireDeclaredStages !== false) {
    const rawStages: unknown =
      manifest === null ? undefined : Reflect.get(manifest, "stages");
    const declared: Set<string> | null =
      Array.isArray(rawStages) &&
      rawStages.every((stage) => typeof stage === "string")
        ? new Set(rawStages as string[])
        : null;

    if (declared !== null) {
      // Failed partial runs remain valid diagnostic evidence; only a passing
      // accept artifact claims a terminal acceptance that needs all upstreams.
      const accept = artifacts.accept;
      const acceptancePassed =
        declared.has("accept") && accept?.status === "pass";
      const requiredForAccept = acceptancePassed
        ? [...REQUIRED_UPSTREAM, "confirm"]
        : [];

      for (const stage of requiredForAccept) {
        if (declared.has(stage)) {
          continue;
        }

        issues.push({
          stage,
          field: "manifest.stages",
          expected: stageFile(stage),
          actual: null,
          code: "missing-stage",
        });
      }

      for (const stage of STAGE_ORDER) {
        if (declared.has(stage) && !artifacts[stage]) {
          issues.push({
            stage,
            field: "artifact",
            expected: stageFile(stage),
            actual: null,
            code: "missing-stage",
          });
        }

        if (!declared.has(stage) && artifacts[stage]) {
          issues.push({
            stage,
            field: "manifest.stages",
            expected: [...declared],
            actual: stage,
            code: "undeclared-stage",
          });
        }
      }
    }
  }

  for (const stage of options.requiredStages ?? []) {
    if (!artifacts[stage]) {
      issues.push({
        stage,
        field: "artifact",
        expected: stageFile(stage),
        actual: null,
        code: "missing-stage",
      });
    }
  }
}

function verifyExpectedBindings(
  manifest: ManifestLike | null,
  options: EvidenceVerificationOptions,
  issues: JsonValue[]
) {
  if (!manifest) {
    return;
  }

  if (
    options.configHash !== undefined &&
    manifest.configHash !== options.configHash
  ) {
    issues.push({
      stage: "manifest",
      field: "configHash",
      expected: options.configHash,
      actual: manifest.configHash ?? null,
      code: "config-hash-mismatch",
    });
  }

  if (
    options.corpusHash !== undefined &&
    manifest.corpusHash !== options.corpusHash
  ) {
    issues.push({
      stage: "manifest",
      field: "corpusHash",
      expected: options.corpusHash,
      actual: manifest.corpusHash ?? null,
      code: "corpus-hash-mismatch",
    });
  }

  if (
    options.expectedRunId != null &&
    manifest.runId !== options.expectedRunId
  ) {
    issues.push({
      stage: "manifest",
      field: "runId",
      expected: options.expectedRunId,
      actual: manifest.runId ?? null,
      code: "run-id-mismatch",
    });
  }

  if (options.expectedCwd != null) {
    const rawCwd: unknown = Reflect.get(manifest, "cwd");
    const recorded = typeof rawCwd === "string" ? rawCwd : null;

    if (
      recorded === null ||
      path.resolve(recorded) !== path.resolve(options.expectedCwd)
    ) {
      issues.push({
        stage: "manifest",
        field: "cwd",
        expected: path.resolve(options.expectedCwd),
        actual: recorded,
        code: "cross-worktree",
      });
    }
  }

  if (options.expectedEnvironment) {
    const git = evaluateGitBinding(manifest, options.expectedEnvironment.git);
    const worktree = evaluateWorktreeBinding(
      manifest,
      options.expectedEnvironment.worktree
    );

    issues.push(...git.issues, ...worktree.issues);

    const revalidation = evaluateWorktreeRevalidation(
      manifest.environment?.worktree,
      options.expectedEnvironment.worktree
    );

    issues.push(...revalidation);
  }
}

function verifyTrustedAnchors(
  manifest: ManifestLike | null,
  chain: VerifiedEvidenceChain | null,
  options: EvidenceVerificationOptions,
  issues: JsonValue[]
) {
  if (options.expectedManifestDigest != null) {
    const actual = manifest ? computeManifestDigest(manifest) : null;

    if (!isSha256Hex(options.expectedManifestDigest)) {
      issues.push({
        stage: "manifest",
        field: "expectedManifestDigest",
        expected: "sha256",
        actual: options.expectedManifestDigest,
        code: "invalid-expected-digest",
      });
    } else if (actual !== options.expectedManifestDigest) {
      issues.push({
        stage: "manifest",
        field: "digest",
        expected: options.expectedManifestDigest,
        actual,
        code: "manifest-digest-mismatch",
      });
    }
  }

  if (options.expectedChainHash != null) {
    const actual = chain?.chainHash ?? null;

    if (!isSha256Hex(options.expectedChainHash)) {
      issues.push({
        stage: "chain",
        field: "expectedChainHash",
        expected: "sha256",
        actual: options.expectedChainHash,
        code: "invalid-expected-digest",
      });
    } else if (actual !== options.expectedChainHash) {
      issues.push({
        stage: "chain",
        field: "chainHash",
        expected: options.expectedChainHash,
        actual,
        code: "chain-hash-mismatch",
      });
    }
  }
}

function verifyConfirmChainRecord(
  artifacts: ArtifactMap,
  expected: {
    genesis: string;
    chainHash: string;
    steps: EvidenceChainStep[];
  } | null,
  issues: JsonValue[]
) {
  const confirm = artifacts.confirm;

  if (!confirm) {
    return;
  }

  if (expected === null) {
    issues.push({
      stage: "confirm",
      field: "chain",
      expected: "verified upstream chain",
      actual: null,
      code: "invalid-confirm-chain",
    });
    return;
  }

  const raw = confirm.chain;

  if (raw === undefined || raw === null) {
    issues.push({
      stage: "confirm",
      field: "chain",
      expected: "recorded confirm chain",
      actual: null,
      code: "invalid-confirm-chain",
    });
    return;
  }

  if (!isRecord(raw)) {
    issues.push({
      stage: "confirm",
      field: "chain",
      expected: "object",
      actual: typeof raw,
      code: "invalid-confirm-chain",
    });
    return;
  }

  const rawGenesis: unknown = Reflect.get(raw, "genesis");
  const rawChainHash: unknown = Reflect.get(raw, "chainHash");
  const rawSteps: unknown = Reflect.get(raw, "steps");

  if (
    typeof rawGenesis !== "string" ||
    !isSha256Hex(rawGenesis) ||
    typeof rawChainHash !== "string" ||
    !isSha256Hex(rawChainHash) ||
    !Array.isArray(rawSteps)
  ) {
    issues.push({
      stage: "confirm",
      field: "chain",
      expected: "valid chain record",
      actual: null,
      code: "invalid-confirm-chain",
    });
    return;
  }

  if (rawGenesis !== expected.genesis) {
    issues.push({
      stage: "confirm",
      field: "chain.genesis",
      expected: expected.genesis,
      actual: rawGenesis,
      code: "chain-hash-mismatch",
    });
  }

  const upstreamOrder = STAGE_ORDER.slice(0, STAGE_ORDER.indexOf("confirm"));
  const seen = new Set<StageName>();
  const recordedStages: StageName[] = [];
  let previousIndex = -1;
  let running = expected.genesis;
  let lastChainHash: string | null = null;

  for (const [index, rawStep] of rawSteps.entries()) {
    if (!isRecord(rawStep)) {
      issues.push({
        stage: "confirm",
        field: `chain.steps[${index}]`,
        expected: "object",
        actual: null,
        code: "invalid-confirm-chain",
      });
      continue;
    }

    const stage: unknown = Reflect.get(rawStep, "stage");
    const payloadHash: unknown = Reflect.get(rawStep, "payloadHash");
    const chainHash: unknown = Reflect.get(rawStep, "chainHash");

    if (
      typeof stage !== "string" ||
      !STAGE_ORDER.includes(stage as StageName) ||
      !isSha256Hex(payloadHash) ||
      !isSha256Hex(chainHash)
    ) {
      issues.push({
        stage: "confirm",
        field: `chain.steps[${index}]`,
        expected: "valid chain step",
        actual: null,
        code: "invalid-confirm-chain",
      });
      continue;
    }

    // SAFETY: the membership check above restricts stage to STAGE_ORDER.
    const stageName = stage as StageName;
    const stageIndex = STAGE_ORDER.indexOf(stageName);

    if (!upstreamOrder.includes(stageName)) {
      issues.push({
        stage: stageName,
        field: "confirm.chain.steps",
        expected: upstreamOrder,
        actual: stageName,
        code: "chain-order-mismatch",
      });
      continue;
    }

    if (seen.has(stageName)) {
      issues.push({
        stage: stageName,
        field: "confirm.chain.steps",
        expected: "unique stage",
        actual: stageName,
        code: "duplicate-stage",
      });
      continue;
    }

    seen.add(stageName);
    recordedStages.push(stageName);

    if (stageIndex <= previousIndex) {
      issues.push({
        stage: stageName,
        field: "confirm.chain.steps",
        expected: "STAGE_ORDER",
        actual: stageName,
        code: "chain-order-mismatch",
      });
    }

    previousIndex = stageIndex;

    const artifact = artifacts[stageName];

    if (!artifact) {
      issues.push({
        stage: stageName,
        field: "chain.steps",
        expected: true,
        actual: null,
        code: "chain-step-missing-artifact",
      });
      continue;
    }

    const artifactPayload = computePayloadHash(artifact);

    if (payloadHash !== artifactPayload) {
      issues.push({
        stage: stageName,
        field: "confirm.chain.payloadHash",
        expected: artifactPayload,
        actual: payloadHash,
        code: "payload-hash-mismatch",
      });
    }

    const evidence = artifact.evidence;

    if (evidence) {
      if (evidence.payloadHash !== artifactPayload) {
        issues.push({
          stage: stageName,
          field: "evidence.payloadHash",
          expected: artifactPayload,
          actual: evidence.payloadHash ?? null,
          code: "payload-hash-mismatch",
        });
      }

      if (evidence.chainHash !== chainHash) {
        issues.push({
          stage: stageName,
          field: "confirm.chain.steps.chainHash",
          expected: evidence.chainHash ?? null,
          actual: chainHash,
          code: "chain-hash-mismatch",
        });
      }
    } else {
      issues.push({
        stage: stageName,
        field: "evidence",
        expected: true,
        actual: null,
        code: "missing-stage-evidence",
      });
    }

    running = sha256(`${running}:${payloadHash}`);

    if (chainHash !== running) {
      issues.push({
        stage: stageName,
        field: `confirm.chain.steps[${index}].chainHash`,
        expected: running,
        actual: chainHash,
        code: "chain-hash-mismatch",
      });
    }

    lastChainHash = running;
  }

  const expectedStages = expected.steps.map((step) => step.stage);

  if (
    expectedStages.length !== recordedStages.length ||
    expectedStages.some((stage, index) => stage !== recordedStages[index])
  ) {
    issues.push({
      stage: "confirm",
      field: "chain.steps",
      expected: expectedStages,
      actual: recordedStages,
      code: "chain-order-mismatch",
    });
  }

  if (rawChainHash !== expected.chainHash) {
    issues.push({
      stage: "confirm",
      field: "chain.chainHash",
      expected: expected.chainHash,
      actual: rawChainHash,
      code: "chain-hash-mismatch",
    });
  }

  if (lastChainHash !== rawChainHash) {
    issues.push({
      stage: "confirm",
      field: "chain.chainHash",
      expected: rawChainHash,
      actual: lastChainHash,
      code: "chain-hash-mismatch",
    });
  }

  for (const stage of upstreamOrder) {
    if (!seen.has(stage)) {
      issues.push({
        stage,
        field: "confirm.chain.steps",
        expected: "present",
        actual: null,
        code: "missing-stage",
      });
    }
  }
}

function resolveEvidenceRoot(outDir: string) {
  const resolved = path.resolve(outDir);
  const stat = safeLstat(resolved);

  if (stat === null) {
    throw new Error(`Cannot read evidence ${resolved}: directory not found`);
  }

  if (stat.isSymbolicLink()) {
    throw new Error(
      `Invalid evidence directory ${resolved}: symbolic links are not allowed`
    );
  }

  if (!stat.isDirectory()) {
    throw new Error(`Cannot read evidence ${resolved}: expected a directory`);
  }

  return resolved;
}

function assertSafeEvidencePath(root: string, target: string, name: string) {
  const rootStat = safeLstat(root);

  if (
    rootStat === null ||
    rootStat.isSymbolicLink() ||
    !rootStat.isDirectory()
  ) {
    throw new Error(
      `Invalid evidence directory ${root}: symbolic links are not allowed`
    );
  }

  const relative = path.relative(root, target);

  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Invalid evidence file name: ${name}`);
  }

  let current = root;

  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const stat = safeLstat(current);

    if (stat === null) {
      break;
    }

    if (stat.isSymbolicLink()) {
      throw new Error(
        `Invalid evidence file ${name}: symbolic links are not allowed`
      );
    }
  }

  const rootReal = safeRealpath(root);
  const ancestor = deepestExistingPath(path.dirname(target));
  const ancestorReal = safeRealpath(ancestor);

  if (
    rootReal === null ||
    ancestorReal === null ||
    (ancestorReal !== rootReal &&
      !ancestorReal.startsWith(`${rootReal}${path.sep}`))
  ) {
    throw new Error(`Invalid evidence file name: ${name}`);
  }
}

function readJsonFileStable<T>(file: string) {
  let descriptor: number | null = null;

  try {
    const before = safeLstat(file);

    if (before === null) {
      throw new Error("file missing");
    }

    if (before.isSymbolicLink()) {
      throw new Error("symbolic links are not allowed");
    }

    if (!before.isFile()) {
      throw new Error("expected a regular file");
    }

    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

    descriptor = fs.openSync(file, flags);
    const opened = fs.fstatSync(descriptor);

    if (!opened.isFile()) {
      throw new Error("expected a regular file");
    }

    if (opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error("file changed before it could be read");
    }

    const contents = fs.readFileSync(descriptor, "utf-8");
    const after = fs.fstatSync(descriptor);

    if (
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs
    ) {
      throw new Error("concurrent modification detected while reading");
    }

    const pathAfter = safeLstat(file);

    if (
      pathAfter === null ||
      pathAfter.isSymbolicLink() ||
      !pathAfter.isFile() ||
      pathAfter.dev !== opened.dev ||
      pathAfter.ino !== opened.ino ||
      pathAfter.size !== opened.size ||
      pathAfter.mtimeMs !== opened.mtimeMs
    ) {
      throw new Error("concurrent modification detected while reading");
    }

    return JSON.parse(contents) as T;
  } catch (error) {
    throw new Error(`Cannot read evidence ${file}: ${errorMessage(error)}`, {
      cause: error,
    });
  } finally {
    if (descriptor !== null) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // Ignore close failures while unwinding.
      }
    }
  }
}

function safeLstat(target: string) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return null;
    }

    throw error;
  }
}

/** 从证据目录加载运行清单；不存在时返回 null。 */
export function loadManifest(outDir: string) {
  const root = path.resolve(outDir);
  const file = path.join(root, MANIFEST_FILE);
  const entry = safeLstat(file);

  if (entry === null) {
    return null;
  }

  assertSafeEvidencePath(root, file, MANIFEST_FILE);
  const parsed = readJsonFileStable<ManifestField>(file);

  return validateManifestDocument(parsed, file);
}

/** 加载证据目录并完成 payload / 链完整性验证；任何不一致都抛错。 */
export function loadArtifacts(outDir: string) {
  const result = collectEvidenceVerification(outDir);

  if (!result.ok) {
    throw new EvidenceVerificationError(result);
  }

  return result.artifacts;
}

/** 在 .vv/reports 下寻找最近一次完整运行目录。 */
export function findLatestReportDir(cwd: string) {
  const root = path.join(cwd, ".vv", "reports");

  if (!fs.existsSync(root)) {
    return null;
  }

  const candidates = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse();

  for (const name of candidates) {
    const directory = path.join(root, name);

    if (fs.existsSync(path.join(directory, MANIFEST_FILE))) {
      return directory;
    }
  }

  return null;
}

/** 生成文件系统安全的运行 id，例如 2026-11-30T23-25-10-123Z。 */
export function createRunId(date: Date = new Date()) {
  return date.toISOString().replaceAll(/[:.]/g, "-");
}

/** 阶段产物只使用 STAGE_META 中登记的文件名。 */
export function artifactFileName(stage: StageName) {
  return stageFile(stage);
}

/**
 * 解析证据目录内的相对文件名并拒绝路径逃逸、父目录或目标 symlink。
 * 供 CLI 与证据写入器共用；合法路径仍可能指向尚未创建的目录。
 */
export function resolveEvidencePath(outDir: string, name: string) {
  const root = path.resolve(outDir);
  const target = path.resolve(root, name);

  if (
    !name ||
    name.includes("\0") ||
    path.isAbsolute(name) ||
    target === root ||
    !target.startsWith(`${root}${path.sep}`)
  ) {
    throw new Error(`Invalid evidence file name: ${name}`);
  }

  assertContainedRealPath(root, target, name);

  return target;
}

function resolveEvidenceFile(outDir: string, name: string) {
  return resolveEvidencePath(outDir, name);
}

function assertContainedRealPath(root: string, target: string, name: string) {
  const rootStat = lstatOrNull(root);

  if (rootStat?.isSymbolicLink()) {
    throw new Error(`Invalid evidence file name: ${name}`);
  }

  const rootReal = safeRealpath(root);

  if (rootReal === null) {
    throw new Error(`Invalid evidence file name: ${name}`);
  }

  let current = root;

  for (const part of path.relative(root, target).split(path.sep)) {
    current = path.join(current, part);
    const entry = lstatOrNull(current);

    if (entry === null) {
      break;
    }

    if (entry.isSymbolicLink()) {
      throw new Error(`Invalid evidence file name: ${name}`);
    }
  }

  const parent = path.dirname(target);
  const ancestor = deepestExistingPath(parent);
  const ancestorReal = safeRealpath(ancestor);

  if (
    ancestorReal === null ||
    (ancestorReal !== rootReal &&
      !ancestorReal.startsWith(`${rootReal}${path.sep}`))
  ) {
    throw new Error(`Invalid evidence file name: ${name}`);
  }
}

function deepestExistingPath(target: string) {
  let current = target;

  for (;;) {
    if (lstatOrNull(current) !== null) {
      return current;
    }

    const parent = path.dirname(current);

    if (parent === current) {
      return current;
    }

    current = parent;
  }
}

function lstatOrNull(target: string) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function safeRealpath(target: string) {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

/** 按证据目录约定的缩进与末尾换行写入 manifest 或阶段产物。 */
export function writeJsonAtomic(
  file: string,
  value: EvidenceManifest | StageArtifact
) {
  writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * 原子写入：同目录随机 O_EXCL 临时文件（0600）、fsync 内容、同目录 rename，
 * 并尽力 fsync 目录；失败时清理临时文件且不删除旧目标。
 */
export function writeTextAtomic(file: string, contents: string) {
  const resolved = path.resolve(file);
  const directory = path.dirname(resolved);
  fs.mkdirSync(directory, { recursive: true });

  const existing = lstatOrNull(resolved);

  if (existing?.isSymbolicLink()) {
    throw new Error(
      `Cannot write evidence ${resolved}: target is a symbolic link`
    );
  }

  if (existing?.isDirectory()) {
    throw new Error(`Cannot write evidence ${resolved}: target is a directory`);
  }

  const temporary = path.join(
    directory,
    `.${path.basename(resolved)}.${process.pid}.${randomUUID()}.tmp`
  );
  let descriptor: number | null = null;

  try {
    descriptor = fs.openSync(
      temporary,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0),
      0o600
    );
    fs.writeFileSync(descriptor, contents, "utf-8");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = null;
    fs.renameSync(temporary, resolved);
    fsyncDirectory(directory);
  } catch (error) {
    if (descriptor !== null) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // Ignore close failures while unwinding the original error.
      }
    }

    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // The temporary file may not exist if open failed.
    }

    throw error;
  }
}

function fsyncDirectory(directory: string) {
  let descriptor: number | null = null;

  try {
    descriptor = fs.openSync(directory, fs.constants.O_RDONLY);
    fs.fsyncSync(descriptor);
  } catch {
    // Directory fsync is best effort on platforms that do not support it.
  } finally {
    if (descriptor !== null) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // Ignore close failures on directory descriptors.
      }
    }
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
