import { performance } from "node:perf_hooks";

import { collectEnvironment } from "./harness/environment.js";
import { sha256, stableStringify } from "./harness/stable.js";
import { createAnalyzer } from "./harness/static-analysis.js";
import { createTransformCache } from "./harness/transform.js";
import { STAGE_META, STAGE_ORDER } from "./stage-order.js";
import { runAccept } from "./stages/accept.js";
import { runConfirm } from "./stages/confirm.js";
import { runDetect } from "./stages/detect.js";
import { runEvaluate } from "./stages/evaluate.js";
import { runTest } from "./stages/test.js";
import { runVerify } from "./stages/verify.js";

const STAGE_FNS = {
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
}) {
  return {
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
    testRunner,
    updateBaseline: Boolean(options.updateBaseline),
    approver: options.approver ?? null,
    note: options.note ?? null,
    now: options.now ?? (() => new Date()),
  };
}

/**
 * 执行单个阶段，并统一附加元数据 / 写入证据。
 *
 * 即使阶段实现抛出异常，也会生成一个 fail 产物，保证后续阶段能看到
 * “这里失败了”，而不是整个运行崩溃。
 */
export async function runStage(name, ctx) {
  const stageFn = STAGE_FNS[name];

  if (!stageFn) {
    throw new Error(`Unknown V&V stage: ${name}`);
  }

  const startedAt = ctx.now().toISOString();
  const started = performance.now();
  let body;

  try {
    body = await stageFn(ctx);
  } catch (error) {
    body = {
      status: "fail",
      error: {
        name: error?.name ?? "Error",
        message: error?.message ?? String(error),
        stack:
          typeof error?.stack === "string"
            ? error.stack.split("\n").slice(0, 8).join("\n")
            : null,
      },
      checks: [],
      summary: {},
    };
  }

  let result = {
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
export async function runStages(ctx, stages = STAGE_ORDER) {
  const results = {};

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
}) {
  const started = now();

  return {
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
    cases: cases.map((testCase) => ({
      id: testCase.id,
      kind: testCase.kind ?? "semantic",
      inputHash: sha256(testCase.code),
      optionsHash: sha256(stableStringify(testCase.options ?? {})),
      capabilities: testCase.capabilities ?? {},
    })),
  };
}

function createRunId(date) {
  return date.toISOString().replaceAll(/[:.]/g, "-");
}

function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}
