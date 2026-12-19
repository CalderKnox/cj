/** 统一的 check / finding 记录构造器，保证阶段产物结构稳定。 */

import type { ParserPlugin } from "@babel/parser";
import type { DeobfuscateOptions } from "@cj/restore/deobfuscate.js";

import type { WaiverConfig, VvConfig } from "../config.js";
import type {
  createAnalyzer,
  FEATURE_KEYS,
  RESIDUE_KEYS,
  RISK_KEYS,
} from "../harness/static-analysis.js";
import type { TestRunner, TestRunnerResult } from "../harness/test-runner.js";
import type {
  createTransformCache,
  TransformOutcome,
} from "../harness/transform.js";
import type { StageName } from "../stage-order.js";
import type { CorpusFloorMode } from "../test-lanes/corpus-floor.js";

export type { TransformOutcome };

/** 证据中允许出现的 JSON 形态；阶段产物在写入前会经过规范化序列化。 */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/** 阶段 check 的三种状态。 */
export type CheckStatus = "pass" | "fail" | "skip";

/** 一条阶段 check 记录。 */
export interface CheckRecord {
  name: string;
  status: CheckStatus;
  detail?: JsonValue;
}

/** finding 的严重级别（历史产物同时使用 warn / warning）。 */
export type Severity = "error" | "info" | "warn" | "warning";

/** 构造 finding 所需的输入字段。 */
export interface FindingInput {
  caseId: string;
  code: string;
  severity: Severity;
  message: string;
  evidence?: JsonValue;
}

/** 带稳定 id 的 finding 记录。 */
export interface FindingRecord {
  id: string;
  caseId: string;
  code: string;
  severity: Severity;
  message: string;
  evidence?: JsonValue;
}

/** 阶段 check 的聚合计数。 */
export interface CheckTotals {
  pass: number;
  fail: number;
  skip: number;
}

/** 构造一条阶段 check 记录。 */
export function check(name: string, status: CheckStatus, detail?: JsonValue) {
  const record: CheckRecord = { name, status };

  if (detail !== undefined) {
    record.detail = detail;
  }

  return record;
}

/** 构造一条通过的 check。 */
export const pass = (name: string, detail?: JsonValue) =>
  check(name, "pass", detail);

/** 构造一条失败的 check。 */
export const fail = (name: string, detail?: JsonValue) =>
  check(name, "fail", detail);

/** 构造一条跳过的 check。 */
export const skip = (name: string, reason: string) =>
  check(name, "skip", { reason });

/** 构造一条带稳定 id 的阶段 finding。 */
export function finding({
  caseId,
  code,
  severity,
  message,
  evidence,
}: FindingInput) {
  const record: FindingRecord = {
    id: `${caseId}:${code}`,
    caseId,
    code,
    severity,
    message,
  };

  if (evidence !== undefined) {
    record.evidence = evidence;
  }

  return record;
}

/** 按字段值统计出现次数。 */
export function countBy(
  list: readonly { [key: string]: string }[],
  key: string
) {
  const counts = new Map<string, number>();

  for (const entry of list) {
    if (!Object.hasOwn(entry, key)) {
      continue;
    }

    const value = Reflect.get(entry, key);

    if (typeof value !== "string") {
      continue;
    }

    counts.set(value, (counts.get(value) ?? 0) + 1);
  }

  return Object.fromEntries(counts);
}

/** 按 check.name 聚合 pass / fail / skip。 */
export function summarizeChecks(
  cases: readonly { checks?: readonly CheckRecord[] }[]
) {
  const byNameMap = new Map<string, CheckTotals>();
  const statuses: CheckStatus[] = ["pass", "fail", "skip"];

  for (const testCase of cases) {
    for (const record of testCase.checks ?? []) {
      let bucket = byNameMap.get(record.name);

      if (!bucket) {
        bucket = { pass: 0, fail: 0, skip: 0 };
        byNameMap.set(record.name, bucket);
      }

      bucket[record.status]++;
    }
  }

  const totals: CheckTotals = { pass: 0, fail: 0, skip: 0 };

  for (const bucket of byNameMap.values()) {
    for (const status of statuses) {
      totals[status] += bucket[status];
    }
  }

  return { totals, byName: Object.fromEntries(byNameMap) };
}

/** 计算通过率；总数为 0 时返回 null。 */
export function rate(passed: number, total: number) {
  if (!total) {
    return null;
  }

  return roundRatio(passed / total);
}

/** 保留四位小数的比率。 */
export function roundRatio(value: number) {
  return Math.round(value * 10_000) / 10_000;
}

/** 按位数四舍五入。 */
export function roundNumber(value: number, digits = 2) {
  const factor = 10 ** digits;

  return Math.round(value * factor) / factor;
}

/** 语料 case 的解析选项，与静态分析的 ParseOptions 保持一致。 */
export interface CaseParseOptions {
  sourceType?: "script" | "module" | "unambiguous";
  parserPlugins?: ParserPlugin[];
  filename?: string;
  attachComment?: boolean;
}

/** case 对可执行能力的声明。 */
export interface CaseCapabilities {
  differential?: boolean;
  differentialReason?: string;
  expectedDivergence?: boolean;
  [key: string]: JsonValue | undefined;
}

/** case 的声明式预期行为。 */
export interface CaseExpectation {
  value?: string;
  [key: string]: JsonValue | undefined;
}

/** 一个 V&V 语料 case 的运行时形状。 */
export interface TestCase {
  id: string;
  code: string;
  options?: DeobfuscateOptions;
  capabilities?: CaseCapabilities;
  expected?: CaseExpectation;
  kind?: string;
}

/** 残留特征 key。 */
export type FeatureKey = (typeof FEATURE_KEYS)[number];

/** 应被消除的残留特征 key。 */
export type ResidueKey = (typeof RESIDUE_KEYS)[number];

/** 安全风险构造 key。 */
export type RiskKey = (typeof RISK_KEYS)[number];

/** 运行一次静态分析。 */
export type Analyzer = ReturnType<typeof createAnalyzer>;

/** 静态分析结果。 */
export type AnalyzerResult = ReturnType<Analyzer>;

/** 变换失败的错误信息。 */
// oxlint-disable-next-line typescript/consistent-type-definitions -- an interface would not be assignable to JsonValue's index signature
export type TransformError = {
  name: string;
  message: string;
};

/** 阶段共享的变换缓存，与 test-lanes 的上下文保持一致。 */
export type TransformCache = ReturnType<typeof createTransformCache>;

/** 按 severity 聚合的 finding 计数。 */
// oxlint-disable-next-line typescript/consistent-type-definitions -- an interface would not be assignable to JsonValue's index signature
export type SeverityCounts = {
  error: number;
  warn: number;
  info: number;
  [key: string]: number;
};

/** lane 汇总的通过 / 失败计数。 */
export interface LaneSummary {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  missing: number;
  findings?: SeverityCounts;
  enabled?: boolean;
  missingLanes?: string[];
  profile?: JsonValue;
  cases?: number;
  verified?: number;
  reverted?: number;
}

/** lane 崩溃时的错误信息。 */
export interface LaneError {
  name: string;
  message: string;
}

/** 一条 lane 执行结果。 */
export interface LaneResult {
  id: string;
  label: string;
  category: string;
  status: string;
  durationMs: number;
  summary?: LaneSummary;
  findings?: FindingRecord[];
  checks?: CheckRecord[];
  error?: LaneError;
}

/** 阶段产物里的证据元数据。 */
export interface ArtifactEvidence {
  schemaVersion: number;
  stage: string;
  payloadHash: string;
  chainHash: string;
  artifact: string;
  writtenAt: string;
  worktreeDigestVersion?: string;
}

/** 阶段产物里的绑定元数据。 */
export interface ArtifactMeta {
  schemaVersion: number;
  configHash: string;
  corpusHash: string;
  toolVersion: string | null;
}

/** verify 产物里的逐 case 记录。 */
export interface VerifyCaseRecord {
  id: string;
  status: string;
  inputHash: string;
  outputHash: string | null;
  durationMs: number;
  checks?: CheckRecord[];
}

/** verify 的差分语义计数。 */
export interface SemanticSummary {
  executed: number;
  matched: number;
  mismatched: number;
  inconclusive: number;
  declaredSkips: number;
  nonSemanticSkips?: number;
  empty: number;
}

/** verify 的声明式预期行为计数。 */
export interface ValidationSummary {
  checked: number;
  passed: number;
  failed: number;
}

/** 差分覆盖率。 */
export interface CoverageRecord {
  executed: number;
  required: number;
  ok: boolean;
}

/** 需求覆盖状态。 */
export type RequirementStatus = "pass" | "fail" | "not-covered";

/** 一条需求可追溯记录；可直接作为 JsonValue 写入证据。 */
export interface RequirementRow {
  id: string;
  text: string;
  status: string;
  evidence: JsonValue;
  [key: string]: JsonValue;
}

/** 需求覆盖汇总。 */
export interface RequirementSummary {
  total: number;
  passed: number;
  failed: number;
  notCovered: number;
}

/** 阈值裁决汇总。 */
export interface ThresholdSummary {
  passed: number;
  failed: number;
  skipped: number;
}

/** 一次重放样本。 */
// oxlint-disable-next-line typescript/consistent-type-definitions -- an interface would not be assignable to JsonValue's index signature
export type ReplaySample = {
  id: string;
  status: string;
  expectedOutputHash: string | null;
  actualOutputHash: string | null;
  error: TransformError | null;
};

/** 重放结果，可直接作为 JsonValue 写入证据。 */
// oxlint-disable-next-line typescript/consistent-type-definitions -- an interface would not be assignable to JsonValue's index signature
export type ReplayResult = {
  total: number;
  matched: number;
  mismatched: number;
  samples: ReplaySample[];
};

/** 阶段产物 summary 的结构（各阶段只填充自己的字段）。 */
export interface StageSummary {
  total?: number;
  executed?: number;
  pending?: number;
  todo?: number;
  passed?: number;
  failed?: number;
  skipped?: number;
  missing?: number;
  errors?: number;
  score?: number | null;
  findings?: SeverityCounts;
  checks?: LaneSummary;
  lanes?: LaneSummary;
  validations?: LaneSummary;
  thresholds?: ThresholdSummary;
  requirements?: RequirementSummary;
  replay?: ReplayResult;
  checksByName?: { [name: string]: CheckTotals };
}

/** confirm 产物里的一份历史链步骤。 */
export interface ChainStep {
  stage: StageName;
  payloadHash: string;
  chainHash: string;
}

/** 任一阶段产物；各阶段只写入自己的字段。 */
export interface StageArtifact {
  status?: string;
  evidence?: ArtifactEvidence | null;
  meta?: ArtifactMeta;
  checks?: LaneResult[];
  lanes?: LaneResult[];
  validations?: LaneResult[];
  findings?: FindingRecord[];
  cases?: VerifyCaseRecord[];
  semantic?: SemanticSummary;
  validation?: ValidationSummary;
  coverage?: CoverageRecord;
  summary?: StageSummary;
  requirements?: RequirementRow[];
  replay?: ReplayResult;
  chain?: JsonValue;
}

/** 已完成的阶段产物集合；缺失的阶段不出现或为 undefined。 */
export interface StageArtifacts {
  detect?: StageArtifact;
  test?: StageArtifact;
  verify?: StageArtifact;
  evaluate?: StageArtifact;
  confirm?: StageArtifact;
  accept?: StageArtifact;
  [stage: string]: StageArtifact | undefined;
}

/** 工作树快照。 */
export interface WorktreeSnapshot {
  available?: boolean;
  digestVersion?: string | null;
  hash?: string | null;
  files?: number | null;
  reason?: string | null;
}

/** git 状态快照。 */
export interface GitSnapshot {
  available?: boolean;
  commit?: string | null;
  branch?: string | null;
  dirty?: boolean | null;
  reason?: string | null;
}

/** manifest 记录的环境信息。 */
export interface EnvironmentRecord {
  git?: GitSnapshot;
  worktree?: WorktreeSnapshot;
}

/** 运行清单的形状（阶段只读取绑定相关字段）。 */
export interface RunManifest {
  runId?: string;
  startedAt?: string;
  command?: string;
  configHash?: string;
  corpusHash?: string;
  contentHash?: string | null;
  environment?: EnvironmentRecord;
}

/** 六个阶段共享的运行时上下文。 */
export interface StageContext {
  config: VvConfig;
  cwd: string;
  configHash: string;
  corpusHash: string;
  cases: readonly TestCase[];
  transforms: TransformCache;
  analyze: Analyzer;
  artifacts: StageArtifacts;
  manifest?: RunManifest | null;
  environment?: EnvironmentRecord;
  now: () => Date;
  updateBaseline?: boolean;
  approver?: string | null;
  note?: string | null;
}

/** test 阶段额外的注入点。 */
export type TestStageContext = StageContext & {
  testRunner?: TestRunner;
  suiteResult?: TestRunnerResult;
  corpusFloorMode?: CorpusFloorMode;
  discoveredTestFiles?: readonly string[];
};

/** 把 corpus 的 DeobfuscateOptions 收窄为静态分析的解析选项。 */
function toAnalyzeOptions(options?: DeobfuscateOptions) {
  if (!options) {
    return {};
  }

  const result: CaseParseOptions = {};

  if (options.sourceType !== undefined) {
    result.sourceType = options.sourceType;
  }

  if (options.filename !== undefined) {
    result.filename = options.filename;
  }

  if (options.parserPlugins !== undefined) {
    // SAFETY: corpora only carry plain parser plugin names; Babel accepts the
    // corresponding ParserPlugin string literals.
    result.parserPlugins = options.parserPlugins.map(
      (plugin) => plugin as ParserPlugin
    );
  }

  return result;
}

/** 使用 corpus case 的选项运行静态分析。 */
export function analyzeSource(
  ctx: StageContext,
  code: string,
  options?: DeobfuscateOptions
) {
  return ctx.analyze(code, toAnalyzeOptions(options));
}

/** 验收条目的状态。 */
export type CriterionStatus = "pass" | "fail" | "waived";

/** 一条验收 criterion。 */
export interface AcceptanceCriterion {
  id: string;
  status: CriterionStatus;
  detail?: JsonValue;
  waiver?: WaiverConfig;
  originalStatus?: CriterionStatus;
  waiverExpired?: boolean;
  waiverInvalid?: boolean;
}
