import type { DeobfuscateOptions } from "@cj/restore/deobfuscate.js";

import type { VvConfig } from "../config.js";
import { execute } from "../harness/execute.js";
import type { createAnalyzer } from "../harness/static-analysis.js";
import type { createTransformCache } from "../harness/transform.js";
import type { LaneFinding, LaneSummary } from "../lanes.js";

/** 语料 case 的能力声明；测试 lane 只读取差分能力。 */
export interface CorpusCapabilities {
  differential?: boolean;
  differentialReason?: string;
  expectedDivergence?: boolean;
}

/** 测试 lane 消费的最小语料 case 形状。 */
export interface CorpusCase {
  id: string;
  code: string;
  kind?: string;
  options?: DeobfuscateOptions;
  capabilities?: CorpusCapabilities;
}

/** 测试套件里单个文件的结果。 */
export interface SuiteFileResult {
  name: string;
  status: string;
  tests: number;
  failed?: number;
}

/** 测试套件结果（只建模 lane 读取的字段）。 */
export interface SuiteResult {
  fileResults?: readonly SuiteFileResult[];
}

/** 测试 lane 的运行时上下文（只建模 test-lanes 目录读取的字段）。 */
export interface TestLaneContext {
  config: VvConfig;
  cases: readonly CorpusCase[];
  transforms: ReturnType<typeof createTransformCache>;
  analyze: ReturnType<typeof createAnalyzer>;
  suiteResult?: SuiteResult;
  /** 真实阶段运行提供仓库根目录，用于落盘失败证据；测试 fixture 可省略。 */
  cwd?: string;
}

/** 测试 lane 的返回值。 */
export interface TestLaneResult {
  status: "pass" | "fail";
  summary: LaneSummary;
  findings: LaneFinding[];
}

/** 测试 lane 的公共形状。 */
export interface TestLane {
  id: string;
  label: string;
  category: "test";
  run: (ctx: TestLaneContext) => TestLaneResult | Promise<TestLaneResult>;
}

/** 在相同的 vm 限制下执行原程序与输出，并给出可比较结论。 */
export function compareBehavior(
  ctx: TestLaneContext,
  originalCode: string,
  outputCode: string,
  filename = "vv-lane.js"
) {
  const options = {
    timeoutMs: ctx.config.execute.timeoutMs,
    maxDepth: ctx.config.execute.maxDepth,
    maxEntries: ctx.config.execute.maxEntries,
    filename,
  };

  const original = execute(originalCode, options);
  const transformed = execute(outputCode, options);
  const comparable =
    !original.truncated &&
    !transformed.truncated &&
    !original.timedOut &&
    !transformed.timedOut;

  return {
    comparable,
    matched: comparable && original.fingerprint === transformed.fingerprint,
    original,
    transformed,
  };
}

/** 把执行结果压缩成可写入证据的快照。 */
export function executionSnapshot(result: ReturnType<typeof execute>) {
  return {
    ok: result.ok,
    timedOut: result.timedOut,
    truncated: result.truncated,
    value: result.ok ? result.value : null,
    error: result.error ?? null,
  };
}
