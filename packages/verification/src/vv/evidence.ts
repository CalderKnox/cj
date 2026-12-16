import fs from "node:fs";
import path from "node:path";

import type { JsonSerializable } from "@cj/engine/hash.js";

import type { VvEnvironment } from "./harness/environment.js";
import { hashJson, sha256 } from "./harness/stable.js";
import { STAGE_ORDER, stageFile } from "./stage-order.js";
import type { StageName } from "./stage-order.js";
import type {
  ArtifactEvidence as BaseArtifactEvidence,
  JsonValue,
  LaneResult,
  StageArtifact as BaseStageArtifact,
  StageSummary as BaseStageSummary,
  LaneSummary as BaseLaneSummary,
} from "./stages/helpers.js";

/** 证据 schema 版本；字段结构变化时递增。 */
export const EVIDENCE_SCHEMA_VERSION = 1;
const MANIFEST_FILE = "run-manifest.json";
const SUMMARY_FILE = "summary.md";

/** 单个阶段产物上的证据信封。 */
export interface StageEvidence {
  schemaVersion: number;
  stage: string;
  payloadHash: string;
  chainHash: string;
  artifact: string;
  writtenAt: string;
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

/** 证据链起点：绑定配置与语料，防止把两次不同运行的产物拼在一起。 */
export function genesisHash({
  configHash,
  corpusHash,
}: {
  configHash: string;
  corpusHash: string;
}) {
  return sha256(`cj-vv/v1:${configHash}:${corpusHash}`);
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

    const payloadHash = computePayloadHash(artifact);
    chain = sha256(`${chain}:${payloadHash}`);
    steps.push({ stage, payloadHash, chainHash: chain });
  }

  return { genesis, chainHash: chain, steps };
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
      manifest.writtenAt = new Date().toISOString();
      writeJsonFile(path.join(outDir, MANIFEST_FILE), manifest);
    },

    writeStage(stage, result) {
      if (!STAGE_ORDER.includes(stage)) {
        throw new Error(`Unknown V&V stage: ${String(stage)}`);
      }

      const payloadHash = computePayloadHash(result);
      chain = sha256(`${chain}:${payloadHash}`);
      artifacts.push(stage);

      const finalResult: StageArtifact = {
        ...result,
        evidence: {
          schemaVersion: EVIDENCE_SCHEMA_VERSION,
          stage,
          payloadHash,
          chainHash: chain,
          artifact: stageFile(stage),
          writtenAt: new Date().toISOString(),
        } satisfies BaseArtifactEvidence,
      };

      writeJsonFile(path.join(outDir, stageFile(stage)), finalResult);

      return { result: finalResult, chainHash: chain };
    },

    writeSummary(markdown) {
      fs.writeFileSync(path.join(outDir, SUMMARY_FILE), markdown, "utf-8");

      return path.join(outDir, SUMMARY_FILE);
    },

    writeText(name, contents) {
      const target = resolveEvidenceFile(outDir, name);

      fs.writeFileSync(target, contents, "utf-8");

      return target;
    },
  };

  return writer;
}

/** 从证据目录加载所有已知阶段产物（缺失的阶段不出现在结果里）。 */
export function loadArtifacts(outDir: string) {
  const artifacts: ArtifactMap = {};

  for (const stage of STAGE_ORDER) {
    const file = path.join(outDir, stageFile(stage));

    if (!fs.existsSync(file)) {
      continue;
    }

    const parsed = readJsonFile<unknown>(file);

    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error(`Cannot read evidence ${file}: expected a JSON object`);
    }

    // SAFETY: artifacts in the evidence directory are written by
    // writeStage()/writeJsonFile(); malformed JSON still throws above.
    artifacts[stage] = parsed as StageArtifact;
  }

  return artifacts;
}

/** 从证据目录加载运行清单；不存在时返回 null。 */
export function loadManifest(outDir: string) {
  const file = path.join(outDir, MANIFEST_FILE);

  if (!fs.existsSync(file)) {
    return null;
  }

  const parsed = readJsonFile<unknown>(file);

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Cannot read evidence ${file}: expected a JSON object`);
  }

  // SAFETY: run-manifest.json is written by writeManifest() in this module;
  // malformed JSON still throws in readJsonFile().
  return parsed as EvidenceManifest;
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

function resolveEvidenceFile(outDir: string, name: string) {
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

  return target;
}

function writeJsonFile(file: string, value: StageArtifact | EvidenceManifest) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
  fs.renameSync(temporary, file);
}

function readJsonFile<T>(file: string) {
  try {
    // SAFETY: every JSON document under the evidence directory is written by
    // writeJsonFile() in this module, so the requested artifact / manifest
    // shape is the document contract; malformed JSON still throws below.
    return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
  } catch (error) {
    throw new Error(`Cannot read evidence ${file}: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
