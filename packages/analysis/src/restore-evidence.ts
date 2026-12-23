/**
 * restore 面向的洞察证据门面：把 `investigate()` 的输出压缩成稳定、纯 JSON
 * 的审计证据，供 `rebuild` / `restore` / `clean` 可选消费。
 *
 * 设计原则：
 * - **单向依赖**：restore → insights；本模块只读取洞察，不反向依赖 restore。
 * - **高内聚**：restore 只需要一个入口，不直接依赖 CFA / CPG / 约束 / 类型
 *   / probe 等内部模块。
 * - **低耦合**：输出是普通对象 / 数组，不含 Map、NodePath 或内部引用；
 *   restore 不接触洞察内部结构。
 * - **只读、失败关闭**：证据不改变任何删除 / 等价判定；`complete=false`
 *   以及 limitations 必须原样披露。
 *
 * 该模块是基础设施，不新增 MECE 分析层。
 */

import type { DynamicValue } from "@cj/core/shared/boundary-values.js";
import { positiveInteger } from "@cj/core/shared/budgets.js";

import type { AnalysisInput } from "./analysis-types.js";
import type {
  InsightTuningOptions,
  InvestigateOptions,
} from "./insight-types.js";
import { investigate } from "./insight.js";
import { provenanceOf } from "./provenance.js";

/** 证据 schema 版本。 */
export const RESTORE_EVIDENCE_VERSION = 1;

const DEFAULT_MAX_INSIGHTS = 200;
const DEFAULT_MAX_PROBES = 200;
const DEFAULT_MAX_SEEDS = 16;

/** restore evidence 的 investigate 子集与输出预算。 */
export interface RestoreEvidenceOptions {
  readonly analyses?: InvestigateOptions["analyses"];
  readonly budgets?: InvestigateOptions["budgets"];
  readonly dynamic?: InvestigateOptions["dynamic"];
  readonly trace?: InvestigateOptions["trace"];
  readonly sourceHash?: string | null;
  readonly cpg?: InvestigateOptions["cpg"];
  readonly maxInsights?: number;
  readonly maxProbes?: number;
  readonly maxSeeds?: number;
  readonly insight?: InsightTuningOptions;
}

interface InsightLocation {
  readonly cfgId?: number | null;
  readonly nodeId?: number | null;
  readonly line?: number | null;
  readonly functionName?: string | null;
}

interface InsightSubject {
  readonly bindingKey?: string | null;
  readonly accessPath?: string | null;
}

interface InsightEvidence {
  readonly kind?: string | null;
  readonly ref?: string | number | null;
  readonly detail?: string | null;
}

interface InsightView {
  readonly id?: string;
  readonly code: string;
  readonly verb?: string | null;
  readonly severity?: string | null;
  readonly confidence?: string | null;
  readonly verdict?: string | null;
  readonly title?: string | null;
  readonly explanation?: string | null;
  readonly location?: InsightLocation | null;
  readonly subject?: InsightSubject | null;
  readonly evidence?: readonly InsightEvidence[];
  readonly contradictory?: boolean;
}

interface ProbeView {
  readonly id: string;
  readonly kind: string;
  readonly cfgId?: number | null;
  readonly nodeId?: number | null;
  readonly question?: string | null;
  readonly expectation?: unknown;
  readonly observation?: unknown;
  readonly priority?: string | null;
}

interface SeedView {
  readonly cfgId: number;
  readonly pathId: string;
  readonly args?: readonly DynamicValue[];
  readonly globals?: Readonly<Record<string, DynamicValue>>;
  readonly partial?: boolean;
  readonly prediction?: {
    readonly available?: boolean;
    readonly feasiblePaths?: number;
    readonly complete?: boolean;
  } | null;
}

/**
 * 生成 restore 可消费的洞察证据。
 *
 * @param {string | object} input - 源码、Babel File / Program AST 或 Program NodePath
 * @param {{
 *   analyses?: string[] | Record<string, boolean>,
 *   budgets?: object,
 *   dynamic?: object,
 *   trace?: object,
 *   sourceHash?: string | null,
 *   cpg?: boolean | object,
 *   maxInsights?: number,
 *   maxProbes?: number,
 *   maxSeeds?: number,
 *   insight?: object,
 * }} [options]
 * @returns {object}
 */
export function createRestoreEvidence(
  input: AnalysisInput,
  options: RestoreEvidenceOptions = {}
) {
  if (
    options != null &&
    (typeof options !== "object" || Array.isArray(options))
  ) {
    throw new TypeError("createRestoreEvidence() expects an options object");
  }

  const settings: RestoreEvidenceOptions = options ?? {};
  const maxInsights = positiveInteger(
    settings.maxInsights,
    DEFAULT_MAX_INSIGHTS
  );
  const maxProbes = positiveInteger(settings.maxProbes, DEFAULT_MAX_PROBES);
  const maxSeeds = positiveInteger(settings.maxSeeds, DEFAULT_MAX_SEEDS);
  let analyses: string[] | Record<string, boolean> | undefined;

  if (settings.analyses === undefined) {
    analyses = undefined;
  } else if (Array.isArray(settings.analyses)) {
    analyses = [...settings.analyses];
  } else {
    // SAFETY: Array.isArray above excludes array input; the remaining union arm is the analysis map.
    analyses = { ...(settings.analyses as Readonly<Record<string, boolean>>) };
  }
  const result = investigate(input, {
    analyses,
    budgets: settings.budgets,
    dynamic: settings.dynamic,
    trace: settings.trace,
    sourceHash: settings.sourceHash,
    cpg: settings.cpg ?? true,
    insight: {
      ...settings.insight,
      includeReport: false,
      mlir: false,
    },
  });
  const insights = (result.insights ?? []).slice(0, maxInsights);
  const probes = (result.probePlan?.probes ?? []).slice(0, maxProbes);
  const seeds = (result.probePlan?.seeds ?? []).slice(0, maxSeeds);
  const truncated = {
    insights: (result.insights?.length ?? 0) > maxInsights,
    probes: (result.probePlan?.probes?.length ?? 0) > maxProbes,
    seeds: (result.probePlan?.seeds?.length ?? 0) > maxSeeds,
  };
  const truncatedAny =
    truncated.insights || truncated.probes || truncated.seeds;
  const underlyingAssessment = result.judgement?.assessment ?? "degraded";
  const assessment =
    truncatedAny && underlyingAssessment === "sound-within-bounds"
      ? "degraded"
      : underlyingAssessment;
  const judgementComplete =
    result.judgement?.complete === true && !truncatedAny;
  const judgementReasons = [
    ...new Set([
      ...(result.judgement?.reasons ?? []),
      ...(truncatedAny ? ["restore-evidence-truncated"] : []),
    ]),
  ].sort();
  const underlyingRisk = result.judgement?.risk;
  const risk =
    underlyingRisk === "high" || underlyingRisk === "medium"
      ? underlyingRisk
      : assessment === "sound-within-bounds"
        ? "low"
        : "medium";
  const limitations = [
    ...new Set([
      ...(result.limitations ?? []),
      ...(truncatedAny ? ["restore-evidence-truncated"] : []),
    ]),
  ].sort();
  const baseComplete =
    result.complete === true &&
    !truncatedAny &&
    assessment === "sound-within-bounds";
  const provenance = provenanceOf({
    sourceHash: result.sourceHash ?? null,
    binding: result.provenance?.binding ?? "not-applicable",
    complete: baseComplete,
    truncated: truncatedAny || result.provenance?.truncated === true,
    conflicts: result.provenance?.conflicts ?? [],
    limitations,
    contradictory: assessment === "contradictory",
  });
  const state = provenance.state;

  return {
    schemaVersion: 1,
    version: RESTORE_EVIDENCE_VERSION,
    engine: "cj-restore-evidence",
    sourceHash: result.sourceHash ?? null,
    assessment,
    state,
    provenance,
    risk,
    // 截断的只读证据不能声明 complete：下游 audit 依赖该标志判断
    // “是否已经看完证据”，静默截断会把它提升成完整证明。
    complete: state === "complete" && baseComplete,
    truncated,
    judgement: {
      assessment,
      state: result.judgement?.state ?? state,
      risk,
      complete: judgementComplete,
      counts: { ...result.judgement?.counts },
      reasons: judgementReasons,
    },
    counts: {
      insights: result.insights?.length ?? 0,
      probes: result.probePlan?.probes?.length ?? 0,
      seeds: result.probePlan?.seeds?.length ?? 0,
      deductions: result.deductions?.length ?? 0,
      contradictions: result.contradictions?.length ?? 0,
      capabilities: result.capabilities?.length ?? 0,
      patterns: result.model?.patterns?.stats?.findings ?? 0,
      fuzzCases: result.fuzz?.cases?.length ?? 0,
      traceCalls: result.trace?.calls?.matched ?? 0,
    },
    insights: insights.map(compactInsight),
    candidates: {
      deadBindings: pick(insights, "possibly-dead-definition", deadBinding),
      unreachableFunctions: pick(
        insights,
        "unreachable-function",
        unreachableFunction
      ),
      recursiveCycles: pick(insights, "recursive-call-cycle", recursiveCycle),
      nonCallableCalls: pick(
        insights,
        "type/call-non-function",
        nonCallableCall
      ),
      contradictions: insights
        .filter((insight) => insight.contradictory === true)
        .map(contradiction),
      patterns: insights
        .filter((insight) => insight.code.startsWith("pattern/"))
        .map(patternCandidate),
    },
    fuzz: result.fuzz
      ? {
          strategy: result.fuzz.strategy,
          cases: result.fuzz.cases?.length ?? 0,
          coverage: { ...result.fuzz.coverage },
          complete: result.fuzz.complete === true,
        }
      : null,
    trace: result.trace
      ? {
          calls: { ...result.trace.calls },
          values: { ...result.trace.values },
          taint: { ...result.trace.taint },
          complete: result.trace.complete === true,
          bound: result.trace.bound === true,
          state: result.trace.state,
          sourceHash: result.trace.sourceHash ?? null,
          provenance: result.trace.provenance,
        }
      : null,
    probes: probes.map(compactProbe),
    seeds: seeds.map(compactSeed),
    limitations,
  };
}

function compactInsight(insight: InsightView) {
  return {
    id: insight.id,
    code: insight.code,
    verb: insight.verb,
    severity: insight.severity,
    confidence: insight.confidence,
    verdict: insight.verdict,
    title: insight.title,
    explanation: insight.explanation,
    location: { ...insight.location },
    subject: { ...insight.subject },
    evidence: (insight.evidence ?? []).map((entry) => ({
      kind: entry.kind,
      ref: entry.ref,
      detail: entry.detail ?? null,
    })),
    contradictory: insight.contradictory === true,
  };
}

function pick<T>(
  insights: readonly InsightView[],
  code: string,
  project: (insight: InsightView) => T | null
) {
  return insights
    .filter((insight) => insight.code === code)
    .map(project)
    .filter((value): value is T => value !== null);
}

function deadBinding(insight: InsightView) {
  return {
    bindingKey: insight.subject?.bindingKey ?? null,
    accessPath: insight.subject?.accessPath ?? null,
    cfgId: insight.location?.cfgId ?? null,
    nodeId: insight.location?.nodeId ?? null,
    line: insight.location?.line ?? null,
    verdict: insight.verdict,
    confidence: insight.confidence,
  };
}

function unreachableFunction(insight: InsightView) {
  return {
    cfgId: insight.location?.cfgId ?? null,
    name: insight.location?.functionName ?? insight.subject?.accessPath ?? null,
    verdict: insight.verdict,
    confidence: insight.confidence,
  };
}

function recursiveCycle(insight: InsightView) {
  return {
    cfgId: insight.location?.cfgId ?? null,
    functions: insight.subject?.bindingKey ?? null,
    verdict: insight.verdict,
    confidence: insight.confidence,
  };
}

function nonCallableCall(insight: InsightView) {
  return {
    bindingKey: insight.subject?.bindingKey ?? null,
    name: insight.subject?.accessPath ?? null,
    cfgId: insight.location?.cfgId ?? null,
    nodeId: insight.location?.nodeId ?? null,
    verdict: insight.verdict,
    confidence: insight.confidence,
  };
}

function patternCandidate(insight: InsightView) {
  return {
    code: insight.code,
    severity: insight.severity,
    line: insight.location?.line ?? null,
    nodeId: insight.location?.nodeId ?? null,
    message: insight.explanation,
  };
}

function contradiction(insight: InsightView) {
  return {
    code: insight.code,
    severity: insight.severity,
    verdict: insight.verdict,
    explanation: insight.explanation,
    location: { ...insight.location },
  };
}

function compactProbe(probe: ProbeView) {
  return {
    id: probe.id,
    kind: probe.kind,
    cfgId: probe.cfgId ?? null,
    nodeId: probe.nodeId ?? null,
    question: probe.question,
    expectation: probe.expectation ?? null,
    observation: probe.observation,
    priority: probe.priority,
  };
}

function compactSeed(seed: SeedView) {
  return {
    cfgId: seed.cfgId,
    pathId: seed.pathId,
    args: [...(seed.args ?? [])],
    globals: { ...seed.globals },
    partial: seed.partial === true,
    prediction: {
      available: seed.prediction?.available === true,
      feasiblePaths: seed.prediction?.feasiblePaths ?? 0,
      complete: seed.prediction?.complete === true,
    },
  };
}
