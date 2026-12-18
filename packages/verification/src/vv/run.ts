import { performance } from "node:perf_hooks";

import type { DeobfuscateOptions } from "@cj/restore/deobfuscate.js";

import type { VvConfig } from "./config.js";
import type { CorpusCase } from "./corpus/index.js";
import { assertManifestStageOrder, createRunId } from "./evidence.js";
import type {
  ArtifactMap,
  EvidenceManifest,
  EvidenceWriter,
  ManifestCase,
  StageArtifact,
} from "./evidence.js";
import { collectEnvironment } from "./harness/environment.js";
import type { VvEnvironment } from "./harness/environment.js";
import { sha256, stableStringify } from "./harness/stable.js";
import { createAnalyzer } from "./harness/static-analysis.js";
import type { TestRunner } from "./harness/test-runner.js";
import { createTransformCache } from "./harness/transform.js";
import { STAGE_META, STAGE_ORDER } from "./stage-order.js";
import type { StageName } from "./stage-order.js";
import { runAccept } from "./stages/accept.js";
import { runConfirm } from "./stages/confirm.js";
import { runDetect } from "./stages/detect.js";
import { runEvaluate } from "./stages/evaluate.js";
import type { StageContext } from "./stages/helpers.js";
import { runTest } from "./stages/test.js";
import { runVerify } from "./stages/verify.js";

/** 去混淆入口；V&V 只依赖这一个异步变换函数。 */
export type DeobfuscateAsync = (
  code: string,
  options?: DeobfuscateOptions
) => Promise<string>;

/** 一次运行的可选控制项。 */
export interface VvRunOptions {
  updateBaseline?: boolean;
  approver?: string | null;
  note?: string | null;
  now?: () => Date;
}

/** `createContext` 的输入。 */
export interface CreateContextOptions {
  cases: readonly CorpusCase[];
  config: VvConfig;
  configHash: string;
  corpusHash: string;
  cwd: string;
  deobfuscateAsync: DeobfuscateAsync;
  testRunner?: TestRunner | null;
  environment?: VvEnvironment | null;
  manifest?: EvidenceManifest | null;
  artifacts?: ArtifactMap | null;
  writer?: EvidenceWriter | null;
  options?: VvRunOptions;
}

/**
 * 六个阶段共享的运行上下文。
 *
 * 在阶段公共上下文之上，补充证据写入、去混淆入口与测试执行器。
 */
export interface VvContext extends StageContext {
  cases: readonly CorpusCase[];
  artifacts: ArtifactMap;
  manifest: EvidenceManifest | null;
  environment: VvEnvironment;
  deobfuscateAsync: DeobfuscateAsync;
  writer: EvidenceWriter | null;
  testRunner: TestRunner | undefined;
}

/** `buildManifest` 的输入。 */
export interface BuildManifestOptions {
  command: string;
  stages: readonly StageName[];
  cases: readonly CorpusCase[];
  config: VvConfig;
  configHash: string;
  corpusHash: string;
  cwd: string;
  environment: VvEnvironment;
  now?: () => Date;
  options?: VvRunOptions;
}

type StageFunction = (ctx: StageContext) => Promise<object>;

const STAGE_FNS: Record<StageName, StageFunction> = {
  detect: runDetect,
  test: runTest,
  verify: runVerify,
  evaluate: runEvaluate,
  confirm: runConfirm,
  accept: runAccept,
};

/**
 * 构造一次 V&V 运行的上下文。
 *
 * 六个阶段共享同一个 transform cache / analyzer / artifacts，保证同一份
 * 输入只变换一次，同时 let 每个阶段都能看到已完成的产物。
 */
export function createContext({
  cases,
  config,
  configHash,
  corpusHash,
  cwd,
  deobfuscateAsync,
  testRunner,
  environment,
  manifest,
  artifacts,
  writer,
  options = {},
}: CreateContextOptions) {
  const context: VvContext = {
    cases,
    config,
    configHash,
    corpusHash,
    cwd,
    deobfuscateAsync,
    transforms: createTransformCache({ deobfuscateAsync }),
    analyze: createAnalyzer(),
    artifacts: artifacts ?? {},
    writer: writer ?? null,
    environment: environment ?? collectEnvironment({ cwd }),
    manifest: manifest ?? null,
    testRunner: testRunner ?? undefined,
    updateBaseline: Boolean(options.updateBaseline),
    approver: options.approver ?? null,
    note: options.note ?? null,
    now: options.now ?? (() => new Date()),
  };

  return context;
}

/**
 * 执行单个阶段，并统一附加元数据 / 写入证据。
 *
 * 即使阶段实现抛出异常，也会生成一个 fail 产物，保证后续阶段能看到
 * “这里失败了”，而不是整个运行崩溃。
 */
export async function runStage(name: StageName, ctx: VvContext) {
  const stageFn = Object.hasOwn(STAGE_FNS, name) ? STAGE_FNS[name] : undefined;

  if (typeof stageFn !== "function") {
    throw new Error(`Unknown V&V stage: ${String(name)}`);
  }

  assertStageCanRun(name, ctx);

  const startedAt = ctx.now().toISOString();
  const started = performance.now();
  const body = await runStageBody(stageFn, ctx);

  let result: StageArtifact = {
    ...body,
    stage: name,
    label: STAGE_META[name]?.label ?? name,
    startedAt,
    durationMs: roundMs(performance.now() - started),
    strict: Boolean(ctx.config.strict),
    meta: {
      schemaVersion: 1,
      configHash: ctx.configHash,
      corpusHash: ctx.corpusHash,
      toolVersion: ctx.environment?.package?.version ?? null,
    },
  };

  if (ctx.writer) {
    result = ctx.writer.writeStage(name, result).result;
  }

  ctx.artifacts[name] = result;

  return result;
}

/** 顺序执行阶段列表。默认完整顺序；跳过阶段会破坏证据链，由验收拒绝。 */
export async function runStages(
  ctx: VvContext,
  stages: readonly StageName[] = STAGE_ORDER
) {
  // Validate the complete request before running a stage so an invalid order
  // cannot leave a partially written evidence chain behind.
  assertManifestStageOrder(
    stages,
    "run stages",
    ctx.config.confirm.requireUpstream
  );

  const results: Partial<Record<StageName, StageArtifact>> = {};

  for (const name of stages) {
    results[name] = await runStage(name, ctx);
  }

  return results;
}

/** 构造运行清单：语料 / 配置 / 环境 / 每个 case 输入的绑定信息。 */
export function buildManifest({
  command,
  stages,
  cases,
  config,
  configHash,
  corpusHash,
  cwd,
  environment,
  now = () => new Date(),
  options = {},
}: BuildManifestOptions) {
  assertManifestStageOrder(
    stages,
    "manifest.stages",
    config.confirm.requireUpstream
  );

  const started = now();
  const caseIds = new Set<string>();

  for (const testCase of cases) {
    if (caseIds.has(testCase.id)) {
      throw new Error(`manifest.cases contains duplicate id: ${testCase.id}`);
    }

    caseIds.add(testCase.id);
  }

  const manifestCases: ManifestCase[] = cases.map((testCase) => ({
    id: testCase.id,
    kind: testCase.kind ?? "semantic",
    inputHash: sha256(testCase.code),
    optionsHash: sha256(stableStringify(testCase.options ?? {})),
    capabilities: testCase.capabilities ?? {},
  }));

  const manifest: EvidenceManifest = {
    schemaVersion: 1,
    runId: createRunId(started),
    command,
    stages,
    startedAt: started.toISOString(),
    cwd,
    configHash,
    corpusHash,
    contentHash: environment?.worktree?.hash ?? null,
    strict: Boolean(config.strict),
    options: {
      updateBaseline: Boolean(options.updateBaseline),
      baseline: config.detect.baseline.enabled
        ? config.detect.baseline.path
        : null,
      approver: options.approver ?? null,
      note: options.note ?? null,
    },
    environment,
    cases: manifestCases,
  };

  return manifest;
}

function assertStageCanRun(name: StageName, ctx: VvContext) {
  const currentIndex = STAGE_ORDER.indexOf(name);

  for (const [index, stage] of STAGE_ORDER.entries()) {
    if (index > currentIndex && ctx.artifacts[stage]) {
      throw new Error(`Stage ${name} is out of order after ${stage}`);
    }
  }

  const declared = ctx.manifest?.stages;

  if (Array.isArray(declared)) {
    assertManifestStageOrder(
      declared,
      "manifest.stages",
      ctx.config.confirm.requireUpstream
    );
  }
}

async function runStageBody(stageFn: StageFunction, ctx: VvContext) {
  try {
    return await stageFn(ctx);
  } catch (error) {
    return {
      status: "fail",
      error: {
        name: errorField(error, "name") ?? "Error",
        message: errorField(error, "message") ?? String(error),
        stack: errorStack(error),
      },
      checks: [],
      summary: {},
    };
  }
}

function roundMs(value: number) {
  return Math.round(value * 1000) / 1000;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorField(error: unknown, field: "name" | "message") {
  if (typeof error === "object" && error !== null && field in error) {
    const value: unknown = Reflect.get(error, field);

    return typeof value === "string" ? value : null;
  }

  return null;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorStack(error: unknown) {
  if (typeof error === "object" && error !== null && "stack" in error) {
    const stack: unknown = Reflect.get(error, "stack");

    return typeof stack === "string"
      ? stack.split("\n").slice(0, 8).join("\n")
      : null;
  }

  return null;
}
